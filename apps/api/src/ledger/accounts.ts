import type { Db } from 'mongodb';
import { col } from '../schema.ts';

export type AccountKind =
  | 'wallet_available' | 'wallet_held' | 'wallet_promo'
  | 'partner_float' | 'partner_payable'
  | 'platform_revenue' | 'gateway_clearing' | 'merchant_clearing' | 'refund_clearing' | 'payout_clearing';

/**
 * Makes sure the account exists and returns its id (its code).
 * Call this BEFORE post(), not inside it: it deliberately runs outside the transaction so a
 * concurrent creation cannot abort a payment. Creating an empty account twice is harmless.
 */
export async function ensureAccount(
  db: Db,
  args: { code: string; kind: AccountKind; ownerId?: string; allowNegative?: boolean },
): Promise<string> {
  const { accounts } = col(db);
  await accounts.updateOne(
    { _id: args.code },
    {
      $setOnInsert: {
        kind: args.kind,
        ownerId: args.ownerId ?? null,
        allowNegative: args.allowNegative ?? false,
        balanceKobo: 0,
        createdAt: new Date(),
      },
    },
    { upsert: true },
  );
  const row = await accounts.findOne({ _id: args.code });
  if (!row) throw new Error(`Account ${args.code} could not be created`);
  if (row.kind !== args.kind) throw new Error(`Account ${args.code} exists with a different kind`);
  return row._id;
}

export async function userWallet(db: Db, userId: string) {
  return {
    available: await ensureAccount(db, { code: `user:${userId}:available`, kind: 'wallet_available', ownerId: userId }),
    held: await ensureAccount(db, { code: `user:${userId}:held`, kind: 'wallet_held', ownerId: userId }),
    promo: await ensureAccount(db, { code: `user:${userId}:promo`, kind: 'wallet_promo', ownerId: userId }),
  };
}

export async function partnerAccounts(db: Db, partnerId: string) {
  return {
    float: await ensureAccount(db, { code: `partner:${partnerId}:float`, kind: 'partner_float', ownerId: partnerId }),
    payable: await ensureAccount(db, { code: `partner:${partnerId}:payable`, kind: 'partner_payable', ownerId: partnerId }),
  };
}

export async function platformAccounts(db: Db) {
  return {
    revenue: await ensureAccount(db, { code: 'platform:revenue', kind: 'platform_revenue' }),
    // Mirrors the bank. Money coming in makes it more negative.
    gateway: await ensureAccount(db, { code: 'platform:gateway', kind: 'gateway_clearing', allowNegative: true }),
    // Mirrors what shoppers paid to markets and shops.
    merchant: await ensureAccount(db, { code: 'platform:merchant', kind: 'merchant_clearing', allowNegative: true }),
    refunds: await ensureAccount(db, { code: 'platform:refunds', kind: 'refund_clearing', allowNegative: true }),
    payouts: await ensureAccount(db, { code: 'platform:payouts', kind: 'payout_clearing', allowNegative: true }),
  };
}

export async function balanceOf(db: Db, accountId: string): Promise<number> {
  const row = await col(db).accounts.findOne({ _id: accountId });
  if (!row) throw new Error(`Unknown account ${accountId}`);
  return row.balanceKobo;
}
