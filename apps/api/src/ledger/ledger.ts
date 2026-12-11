import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import { assertKobo, type Kobo } from '@logistics/domain';
import { StaleSnapshotError, type Tx } from '../db.ts';
import { col } from '../schema.ts';

/**
 * Double-entry ledger.
 * An entry's amount is signed: positive adds to the account, negative takes away.
 * Every journal sums to zero, so money is only ever moved, never created or lost.
 *
 * Where each guarantee lives:
 *  - sums to zero, wallets never negative: checked here AND by database validators (schema.ts)
 *  - all-or-nothing, no double spend: one multi-document transaction + a guarded balance update
 *  - retries safe: unique idempotency key
 *  - never edited or deleted: nothing here does it. MongoDB cannot forbid it, so in production
 *    the app's database user must have insert and read rights on `journals`, nothing more.
 */
export interface Entry {
  accountId: string;
  amountKobo: Kobo;
}

export interface PostInput {
  /** Same key + same content = no-op. Same key + different content = error. Retries are always safe. */
  idempotencyKey: string;
  kind: string;
  jobId?: string;
  reference?: string;
  entries: Entry[];
}

export class InsufficientFundsError extends Error {
  constructor(public accountId: string) {
    super(`Account ${accountId} does not have enough money`);
  }
}
export class IdempotencyConflictError extends Error {}
export class LedgerError extends Error {}

function hashPayload(input: PostInput): string {
  const entries = [...input.entries].sort((a, b) => a.accountId.localeCompare(b.accountId));
  return createHash('sha256')
    .update(JSON.stringify({ kind: input.kind, jobId: input.jobId ?? null, reference: input.reference ?? null, entries }))
    .digest('hex');
}

/**
 * Posts one journal inside the caller's transaction (see withTransaction).
 * Accounts must already exist: create them first with the helpers in accounts.ts.
 */
export async function post(tx: Tx, input: PostInput): Promise<{ journalId: string; replayed: boolean }> {
  if (!input.idempotencyKey) throw new LedgerError('idempotencyKey is required');
  if (input.entries.length < 2) throw new LedgerError('A journal needs at least two entries');
  let sum = 0;
  const seen = new Set<string>();
  for (const e of input.entries) {
    assertKobo(e.amountKobo, 'entry amount');
    if (e.amountKobo === 0) throw new LedgerError('Entries cannot be zero');
    if (seen.has(e.accountId)) throw new LedgerError('An account may appear once per journal');
    seen.add(e.accountId);
    sum += e.amountKobo;
  }
  if (sum !== 0) throw new LedgerError(`Journal does not balance (sum ${sum})`);

  const { journals, accounts } = col(tx.db);
  const session = tx.session;
  const payloadHash = hashPayload(input);

  const existing = await journals.findOne({ idempotencyKey: input.idempotencyKey }, { session });
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      throw new IdempotencyConflictError(`Key ${input.idempotencyKey} was already used for a different journal`);
    }
    return { journalId: existing._id, replayed: true };
  }

  const found = await accounts.find({ _id: { $in: [...seen] } }, { session }).toArray();
  if (found.length !== seen.size) {
    // Accounts are created outside the transaction, so one made just now may not be visible in it yet.
    if ((await accounts.countDocuments({ _id: { $in: [...seen] } })) === seen.size) {
      throw new StaleSnapshotError('Account created after this transaction began');
    }
    throw new LedgerError('Unknown account in journal');
  }
  const byId = new Map(found.map((a) => [a._id, a]));

  // Fixed order, so every journal touches accounts the same way.
  for (const e of [...input.entries].sort((a, b) => a.accountId.localeCompare(b.accountId))) {
    const account = byId.get(e.accountId)!;
    // The balance check is part of the update, so two payments can never both spend the same money.
    const guard = account.allowNegative || e.amountKobo > 0 ? {} : { balanceKobo: { $gte: -e.amountKobo } };
    const result = await accounts.updateOne({ _id: e.accountId, ...guard }, { $inc: { balanceKobo: e.amountKobo } }, { session });
    if (result.matchedCount === 0) throw new InsufficientFundsError(e.accountId);
  }

  const journalId = crypto.randomUUID();
  await journals.insertOne(
    {
      _id: journalId,
      idempotencyKey: input.idempotencyKey,
      kind: input.kind,
      jobId: input.jobId ?? null,
      reference: input.reference ?? null,
      payloadHash,
      entries: input.entries.map((e) => ({ accountId: e.accountId, amountKobo: e.amountKobo })),
      createdAt: new Date(),
    },
    { session },
  );
  return { journalId, replayed: false };
}

/** Accounts whose stored balance differs from the sum of their journal entries. Should always be empty. */
export async function verifyBalances(db: Db): Promise<{ code: string; stored: number; actual: number }[]> {
  const { journals, accounts } = col(db);
  const sums = await journals
    .aggregate<{ _id: string; sum: number }>([
      { $unwind: '$entries' },
      { $group: { _id: '$entries.accountId', sum: { $sum: '$entries.amountKobo' } } },
    ])
    .toArray();
  const actual = new Map(sums.map((s) => [s._id, s.sum]));
  const bad: { code: string; stored: number; actual: number }[] = [];
  for await (const a of accounts.find()) {
    const expected = actual.get(a._id) ?? 0;
    if (a.balanceKobo !== expected) bad.push({ code: a._id, stored: a.balanceKobo, actual: expected });
  }
  return bad;
}
