import { assertKobo, type Kobo, MoneyError } from '@logistics/domain';
import type { Tx } from '../db.ts';
import { partnerAccounts, platformAccounts, userWallet } from './accounts.ts';
import { post } from './ledger.ts';

/*
 * Money movements for the product's rules. Each is one balanced journal, safe to retry.
 * Amounts the business decides (partner earnings, fees) come from the caller, loaded from settings.
 *
 * Customer pays → available -> held        (platform holds payment)
 * Delivered     → held -> partner payable + platform revenue
 * Cancelled     → held -> available        (refund to wallet, the default)
 */

function positive(value: Kobo, label: string): void {
  assertKobo(value, label);
  if (value <= 0) throw new MoneyError(`${label} must be above zero`);
}

/** Money arrives from the payment provider into the customer's wallet. */
export async function topUp(tx: Tx, a: { userId: string; amountKobo: Kobo; gatewayRef: string }) {
  positive(a.amountKobo, 'top-up');
  const w = await userWallet(tx.db, a.userId);
  const p = await platformAccounts(tx.db);
  return post(tx, {
    idempotencyKey: `topup:${a.gatewayRef}`,
    kind: 'top_up',
    reference: a.gatewayRef,
    entries: [
      { accountId: p.gateway, amountKobo: -a.amountKobo },
      { accountId: w.available, amountKobo: a.amountKobo },
    ],
  });
}

/** Customer pays for a job. Money moves to held until delivery is confirmed. Fails if the wallet is short. */
export async function holdForJob(tx: Tx, a: { userId: string; jobId: string; amountKobo: Kobo; part?: string }) {
  positive(a.amountKobo, 'hold');
  const w = await userWallet(tx.db, a.userId);
  return post(tx, {
    idempotencyKey: `hold:${a.jobId}:${a.part ?? 'main'}`,
    kind: 'job_hold',
    jobId: a.jobId,
    entries: [
      { accountId: w.available, amountKobo: -a.amountKobo },
      { accountId: w.held, amountKobo: a.amountKobo },
    ],
  });
}

/** Courier delivered: held money goes to the rider's payable balance and the platform's revenue. */
export async function releaseCourier(
  tx: Tx,
  a: { customerId: string; partnerId: string; jobId: string; totalKobo: Kobo; partnerEarningKobo: Kobo },
) {
  positive(a.totalKobo, 'total');
  assertKobo(a.partnerEarningKobo, 'partner earning');
  if (a.partnerEarningKobo < 0 || a.partnerEarningKobo > a.totalKobo) throw new MoneyError('Partner earning is out of range');
  const w = await userWallet(tx.db, a.customerId);
  const partner = await partnerAccounts(tx.db, a.partnerId);
  const p = await platformAccounts(tx.db);
  const platformShare = a.totalKobo - a.partnerEarningKobo;
  return post(tx, {
    idempotencyKey: `release:${a.jobId}`,
    kind: 'courier_release',
    jobId: a.jobId,
    entries: [
      { accountId: w.held, amountKobo: -a.totalKobo },
      { accountId: partner.payable, amountKobo: a.partnerEarningKobo },
      { accountId: p.revenue, amountKobo: platformShare },
    ].filter((e) => e.amountKobo !== 0),
  });
}

/** Money held for a job returns to the customer's wallet. `refundId` makes each partial refund distinct. */
export async function refundToWallet(tx: Tx, a: { userId: string; jobId: string; refundId: string; amountKobo: Kobo }) {
  positive(a.amountKobo, 'refund');
  const w = await userWallet(tx.db, a.userId);
  return post(tx, {
    idempotencyKey: `refund:${a.jobId}:${a.refundId}`,
    kind: 'refund_to_wallet',
    jobId: a.jobId,
    entries: [
      { accountId: w.held, amountKobo: -a.amountKobo },
      { accountId: w.available, amountKobo: a.amountKobo },
    ],
  });
}

/** Shopper is given money for the goods. Cannot exceed what the customer has paid and held. */
export async function fundShopper(
  tx: Tx,
  a: { customerId: string; shopperId: string; jobId: string; amountKobo: Kobo; part?: string },
) {
  positive(a.amountKobo, 'float');
  const w = await userWallet(tx.db, a.customerId);
  const s = await partnerAccounts(tx.db, a.shopperId);
  return post(tx, {
    idempotencyKey: `float:${a.jobId}:${a.part ?? 'main'}`,
    kind: 'shopper_float',
    jobId: a.jobId,
    entries: [
      { accountId: w.held, amountKobo: -a.amountKobo },
      { accountId: s.float, amountKobo: a.amountKobo },
    ],
  });
}

/**
 * Shopping delivered and reconciled, in one journal:
 *  - the float is cleared: items spent go out to merchants, the rest returns to the customer's wallet
 *  - held fees go to the shopper's payable balance and platform revenue
 * `floatFundedKobo` must be everything given to the shopper for this job.
 * Throws if the shopper spent more than the float: that needs customer approval first.
 */
export async function settleShopping(
  tx: Tx,
  a: {
    customerId: string; shopperId: string; jobId: string;
    floatFundedKobo: Kobo; itemsActualKobo: Kobo; feesKobo: Kobo; shopperEarningKobo: Kobo;
  },
) {
  positive(a.floatFundedKobo, 'float funded');
  assertKobo(a.itemsActualKobo, 'items actual');
  positive(a.feesKobo, 'fees');
  assertKobo(a.shopperEarningKobo, 'shopper earning');
  if (a.itemsActualKobo < 0 || a.itemsActualKobo > a.floatFundedKobo) {
    throw new MoneyError('Items cost more than the money given to the shopper');
  }
  if (a.shopperEarningKobo < 0 || a.shopperEarningKobo > a.feesKobo) throw new MoneyError('Shopper earning is out of range');

  const w = await userWallet(tx.db, a.customerId);
  const s = await partnerAccounts(tx.db, a.shopperId);
  const p = await platformAccounts(tx.db);
  const returned = a.floatFundedKobo - a.itemsActualKobo;
  return post(tx, {
    idempotencyKey: `settle:${a.jobId}`,
    kind: 'shopping_settle',
    jobId: a.jobId,
    entries: [
      { accountId: s.float, amountKobo: -a.floatFundedKobo },
      { accountId: p.merchant, amountKobo: a.itemsActualKobo },
      { accountId: w.available, amountKobo: returned },
      { accountId: w.held, amountKobo: -a.feesKobo },
      { accountId: s.payable, amountKobo: a.shopperEarningKobo },
      { accountId: p.revenue, amountKobo: a.feesKobo - a.shopperEarningKobo },
    ].filter((e) => e.amountKobo !== 0),
  });
}

/* Refunds that leave through the payment provider. Money waits in refund clearing until the provider answers. */

export async function startExternalRefund(
  tx: Tx,
  a: { userId: string; refundId: string; amountKobo: Kobo; from: 'held' | 'available'; jobId?: string },
) {
  positive(a.amountKobo, 'refund');
  const w = await userWallet(tx.db, a.userId);
  const p = await platformAccounts(tx.db);
  return post(tx, {
    idempotencyKey: `ext-refund-start:${a.refundId}`,
    kind: 'external_refund_start',
    jobId: a.jobId,
    reference: a.refundId,
    entries: [
      { accountId: w[a.from], amountKobo: -a.amountKobo },
      { accountId: p.refunds, amountKobo: a.amountKobo },
    ],
  });
}

/** Succeeded: the money has left. Failed: it goes to the customer's wallet, so nothing is lost. */
export async function finishExternalRefund(
  tx: Tx,
  a: { userId: string; refundId: string; amountKobo: Kobo; succeeded: boolean; jobId?: string },
) {
  positive(a.amountKobo, 'refund');
  const w = await userWallet(tx.db, a.userId);
  const p = await platformAccounts(tx.db);
  return post(tx, {
    idempotencyKey: `ext-refund-finish:${a.refundId}`,
    kind: a.succeeded ? 'external_refund_sent' : 'external_refund_failed',
    jobId: a.jobId,
    reference: a.refundId,
    entries: [
      { accountId: p.refunds, amountKobo: -a.amountKobo },
      { accountId: a.succeeded ? p.gateway : w.available, amountKobo: a.amountKobo },
    ],
  });
}

/** Shopping order ended with nothing bought: returned float and held money go back to the wallet. */
export async function cancelShoppingMoney(
  tx: Tx,
  a: { customerId: string; shopperId: string; jobId: string; floatSentKobo: Kobo; heldKobo: Kobo },
) {
  assertKobo(a.floatSentKobo, 'float');
  assertKobo(a.heldKobo, 'held');
  const w = await userWallet(tx.db, a.customerId);
  const s = await partnerAccounts(tx.db, a.shopperId);
  return post(tx, {
    idempotencyKey: `cancel-shopping:${a.jobId}`,
    kind: 'shopping_cancel',
    jobId: a.jobId,
    entries: [
      { accountId: s.float, amountKobo: -a.floatSentKobo },
      { accountId: w.held, amountKobo: -a.heldKobo },
      { accountId: w.available, amountKobo: a.floatSentKobo + a.heldKobo },
    ].filter((e) => e.amountKobo !== 0),
  });
}
