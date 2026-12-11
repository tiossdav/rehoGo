import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import type { Database } from '../db.ts';
import { HttpError } from '../http.ts';
import { col, type UserDoc } from '../schema.ts';
import type { SendSms } from './sms.ts';

/** Proposed values (PRD P17), not yet approved. They belong in admin settings later. */
export const AUTH_RULES = {
  codeLifetimeMs: 10 * 60_000,
  resendAfterMs: 60_000,
  codesPerHour: 5,
  wrongTries: 5,
  sessionLifetimeMs: 30 * 24 * 60 * 60_000,
};

export interface AuthDeps {
  d: Database;
  secret: string;
  sendSms: SendSms;
  now?: () => Date;
}

const clock = (deps: AuthDeps) => deps.now?.() ?? new Date();
// Keyed, so a copy of the database alone cannot be used to guess six-digit codes.
const hashCode = (deps: AuthDeps, phone: string, code: string) =>
  createHmac('sha256', deps.secret).update(`${phone}:${code}`).digest('hex');
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function requestCode(deps: AuthDeps, phone: string): Promise<{ resendAfterSeconds: number }> {
  const { otps } = col(deps.d.db);
  const now = clock(deps);
  const previous = await otps.findOne({ _id: phone });
  const sameWindow = previous && now.getTime() - previous.windowStart.getTime() < 3_600_000;
  if (previous && now.getTime() - previous.sentAt.getTime() < AUTH_RULES.resendAfterMs) {
    throw new HttpError(429, 'wait_before_resending');
  }
  if (sameWindow && previous.sentInWindow >= AUTH_RULES.codesPerHour) throw new HttpError(429, 'too_many_codes');

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  try {
    // Matching on the old sentAt means two requests at once cannot both send.
    await otps.updateOne(
      { _id: phone, ...(previous ? { sentAt: previous.sentAt } : { sentAt: { $exists: false } }) },
      {
        $set: {
          codeHash: hashCode(deps, phone, code),
          expiresAt: new Date(now.getTime() + AUTH_RULES.codeLifetimeMs),
          sentAt: now,
          tries: 0,
          windowStart: sameWindow ? previous.windowStart : now,
          sentInWindow: sameWindow ? previous.sentInWindow + 1 : 1,
          removeAt: new Date(now.getTime() + 3_600_000),
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) throw new HttpError(429, 'wait_before_resending');
    throw err;
  }
  await deps.sendSms(phone, `Your sign-in code is ${code}. It expires in 10 minutes. Do not share it.`);
  return { resendAfterSeconds: AUTH_RULES.resendAfterMs / 1000 };
}

export async function verifyCode(deps: AuthDeps, phone: string, code: string) {
  const { otps, users, sessions } = col(deps.d.db);
  const now = clock(deps);
  // Count the try before comparing, so parallel guesses cannot exceed the limit.
  const otp = await otps.findOneAndUpdate(
    { _id: phone, expiresAt: { $gt: now }, tries: { $lt: AUTH_RULES.wrongTries } },
    { $inc: { tries: 1 } },
  );
  const given = Buffer.from(hashCode(deps, phone, code));
  if (!otp || !timingSafeEqual(given, Buffer.from(otp.codeHash))) throw new HttpError(401, 'wrong_or_expired_code');
  // A code works once. Only the request that spends it continues.
  const spent = await otps.updateOne({ _id: phone, codeHash: otp.codeHash, expiresAt: { $gt: now } }, { $set: { expiresAt: new Date(0) } });
  if (spent.modifiedCount === 0) throw new HttpError(401, 'wrong_or_expired_code');

  const created = await users.updateOne(
    { phone },
    { $setOnInsert: { _id: crypto.randomUUID(), phone, fullName: null, roles: ['customer'], blocked: false, createdAt: now } },
    { upsert: true },
  );
  const user = (await users.findOne({ phone }))!;
  if (user.blocked) throw new HttpError(403, 'account_blocked');

  const token = randomBytes(32).toString('base64url');
  await sessions.insertOne({
    _id: hashToken(token), userId: user._id, createdAt: now,
    expiresAt: new Date(now.getTime() + AUTH_RULES.sessionLifetimeMs),
  });
  return { token, user, isNew: created.upsertedCount === 1 };
}

export async function userForToken(deps: AuthDeps, token: string): Promise<UserDoc | null> {
  const { sessions, users } = col(deps.d.db);
  const session = await sessions.findOne({ _id: hashToken(token), expiresAt: { $gt: clock(deps) } });
  if (!session) return null;
  const user = await users.findOne({ _id: session.userId });
  return user && !user.blocked ? user : null;
}

export async function signOut(deps: AuthDeps, token: string): Promise<void> {
  await col(deps.d.db).sessions.deleteOne({ _id: hashToken(token) });
}
