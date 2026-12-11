import { Router } from 'express';
import { bearer, currentUser, limitPerIp, requireUser } from '../auth/middleware.ts';
import { normalisePhone } from '../auth/phone.ts';
import { type AuthDeps, requestCode, signOut, verifyCode } from '../auth/service.ts';
import { body, HttpError } from '../http.ts';
import { col, type UserDoc } from '../schema.ts';

const publicUser = (u: UserDoc) => ({ id: u._id, phone: u.phone, fullName: u.fullName, roles: u.roles });

function phoneFrom(value: unknown): string {
  const phone = normalisePhone(value);
  if (!phone) throw new HttpError(400, 'invalid_phone');
  return phone;
}

export function authRoutes(deps: AuthDeps) {
  const r = Router();
  const limit = limitPerIp(30, 10 * 60_000);

  r.post('/auth/code', limit, async (req, res) => {
    res.status(202).json(await requestCode(deps, phoneFrom(body(req).phone)));
  });

  r.post('/auth/verify', limit, async (req, res) => {
    const { phone, code } = body(req);
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new HttpError(400, 'invalid_code');
    const result = await verifyCode(deps, phoneFrom(phone), code);
    res.json({ token: result.token, isNew: result.isNew, user: publicUser(result.user) });
  });

  r.post('/auth/logout', requireUser(deps), async (req, res) => {
    await signOut(deps, bearer(req)!);
    res.status(204).end();
  });

  r.get('/me', requireUser(deps), (_req, res) => {
    res.json(publicUser(currentUser(res)));
  });

  r.patch('/me', requireUser(deps), async (req, res) => {
    const name = body(req).fullName;
    if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 80) throw new HttpError(400, 'invalid_name');
    const user = await col(deps.d.db).users.findOneAndUpdate(
      { _id: currentUser(res)._id },
      { $set: { fullName: name.trim() } },
      { returnDocument: 'after' },
    );
    res.json(publicUser(user!));
  });

  return r;
}
