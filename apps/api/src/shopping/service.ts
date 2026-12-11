import { assertTransition, quoteShopping } from '@logistics/domain';
import { type Database, type Tx, withTransaction } from '../db.ts';
import { HttpError } from '../http.ts';
import { holdForJob, refundToWallet } from '../ledger/flows.ts';
import type { OpayClient } from '../payments/opay.ts';
import { startBankTransfer, startPayment } from '../payments/service.ts';
import { col, type Place } from '../schema.ts';
import { getShoppingSettings } from './settings.ts';
import type { ShoppingDoc, ShoppingItem } from './types.ts';

/* The customer's side of a shopping order. */

export interface NewItem {
  name: string;
  quantity: number;
  unit: string;
  note: string | null;
  substitution: ShoppingItem['substitution'];
  /** What the customer expects to pay for the whole line. */
  budgetKobo?: number;
  priceListId?: string;
}

/** Fees and price list come from settings. The customer only supplies budgets. */
export async function createOrder(
  d: Database,
  a: { customerId: string; store: Place; dropoff: Place; receiver: { name: string; phone: string }; items: NewItem[]; now: Date },
): Promise<ShoppingDoc> {
  const settings = await getShoppingSettings(d);
  if (!settings) throw new HttpError(503, 'pricing_not_set');
  const items: ShoppingItem[] = a.items.map(({ budgetKobo, priceListId, ...item }) => {
    const listed = settings.priceList.find((p) => p.id === priceListId);
    const estimateKobo = budgetKobo ?? (listed ? Math.round(listed.priceKobo * item.quantity) : 0);
    if (estimateKobo <= 0) throw new HttpError(400, 'item_needs_a_budget');
    return { ...item, id: crypto.randomUUID(), estimateKobo, status: 'pending' };
  });
  const order: ShoppingDoc = {
    _id: crypto.randomUUID(), customerId: a.customerId, status: 'draft',
    history: [{ status: 'draft', at: a.now, actor: a.customerId }],
    store: a.store, dropoff: a.dropoff, receiver: a.receiver, items,
    price: quoteShopping({
      estimateKobo: items.reduce((sum, i) => sum + i.estimateKobo, 0),
      bufferBps: settings.bufferBps, serviceFeeKobo: settings.serviceFeeKobo, deliveryFeeKobo: settings.deliveryFeeKobo,
    }),
    approvedExtraKobo: 0, floatSentKobo: 0, approval: null, receiptIds: [], needsReview: false,
    paidAt: null, createdAt: a.now, version: 0,
  };
  await col(d.db).shopping.insertOne(order);
  return order;
}

export async function findOrder(d: Database, customerId: string, id: string): Promise<ShoppingDoc> {
  const order = await col(d.db).shopping.findOne({ _id: id, customerId });
  if (!order) throw new HttpError(404, 'not_found');
  return order;
}

/** draft → paid → matching, with the money held. False if the order is not waiting for this payment. */
export async function markShoppingPaid(
  tx: Tx,
  a: { jobId: string; customerId: string; amountKobo: number; part: string },
): Promise<boolean> {
  assertTransition('shopping', 'draft', 'paid');
  assertTransition('shopping', 'paid', 'matching');
  const now = new Date();
  const claimed = await col(tx.db).shopping.updateOne(
    { _id: a.jobId, customerId: a.customerId, status: 'draft', 'price.totalKobo': a.amountKobo },
    {
      $set: { status: 'matching', paidAt: now },
      $push: { history: { $each: [{ status: 'paid', at: now, actor: a.customerId }, { status: 'matching', at: now, actor: 'system' }] } },
    },
    { session: tx.session },
  );
  if (claimed.matchedCount === 0) return false;
  await holdForJob(tx, { userId: a.customerId, jobId: a.jobId, amountKobo: a.amountKobo, part: a.part });
  return true;
}

export async function payFromWallet(d: Database, customerId: string, id: string): Promise<ShoppingDoc> {
  const order = await findOrder(d, customerId, id);
  await withTransaction(d, async (tx) => {
    const paid = await markShoppingPaid(tx, { jobId: id, customerId, amountKobo: order.price.totalKobo, part: 'wallet' });
    if (!paid) throw new HttpError(409, 'order_not_awaiting_payment');
  });
  return findOrder(d, customerId, id);
}

export async function payWithOpay(d: Database, opay: OpayClient, a: { customerId: string; jobId: string; method: 'checkout' | 'transfer' }) {
  const order = await findOrder(d, a.customerId, a.jobId);
  if (order.status !== 'draft') throw new HttpError(409, 'order_not_awaiting_payment');
  const { payments } = col(d.db);
  const open = await payments.findOne({
    jobId: order._id, status: 'pending', createdAt: { $gt: new Date(Date.now() - 25 * 60_000) },
    ...(a.method === 'transfer' ? { transfer: { $exists: true } } : { cashierUrl: { $ne: null } }),
  });
  if (open) return open;
  const start = a.method === 'transfer' ? startBankTransfer : startPayment;
  const { reference } = await start(d, opay, { userId: a.customerId, amountKobo: order.price.totalKobo, purpose: 'job', jobId: order._id });
  return (await payments.findOne({ _id: reference }))!;
}

/** Free, full refund, only while no shopper is assigned. */
export async function cancelOrder(d: Database, customerId: string, id: string): Promise<ShoppingDoc> {
  await findOrder(d, customerId, id);
  await withTransaction(d, async (tx) => {
    const before = await col(tx.db).shopping.findOneAndUpdate(
      { _id: id, customerId, status: { $in: ['draft', 'matching', 'no_partner'] } },
      { $set: { status: 'cancelled' }, $push: { history: { status: 'cancelled', at: new Date(), actor: customerId } } },
      { session: tx.session, returnDocument: 'before' },
    );
    if (!before) throw new HttpError(409, 'cannot_cancel_now');
    assertTransition('shopping', before.status, 'cancelled');
    if (before.paidAt) await refundToWallet(tx, { userId: customerId, jobId: id, refundId: 'cancel', amountKobo: before.price.totalKobo });
  });
  return findOrder(d, customerId, id);
}

/**
 * The customer's answer to a shopper's question. Approving a higher price takes the difference from
 * the wallet first (402 if short: top up and approve again, while the question is still open).
 */
export async function answerApproval(d: Database, a: { customerId: string; jobId: string; approve: boolean; now: Date }) {
  await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const order = await c.shopping.findOne({ _id: a.jobId, customerId: a.customerId }, { session: tx.session });
    if (!order) throw new HttpError(404, 'not_found');
    const ask = order.approval;
    if (order.status !== 'awaiting_approval' || !ask || ask.expiresAt <= a.now) throw new HttpError(409, 'nothing_to_approve');
    assertTransition('shopping', 'awaiting_approval', 'shopping');

    let extra = 0;
    const items = order.items.map((i): ShoppingItem => {
      if (i.id !== ask.itemId) return i;
      if (!a.approve) return { ...i, status: 'unavailable' };
      return { ...i, approved: { priceKobo: ask.priceKobo, substituteName: ask.substituteName } };
    });
    if (a.approve) {
      const spent = order.items.reduce((sum, i) => sum + (i.priceKobo ?? 0), 0);
      extra = Math.max(0, spent + ask.priceKobo - order.price.authorisedLimitKobo - order.approvedExtraKobo);
    }
    const done = await c.shopping.updateOne(
      { _id: order._id, version: order.version },
      {
        $set: { status: 'shopping', approval: null, items },
        $inc: { version: 1, approvedExtraKobo: extra },
        $push: { history: { status: 'shopping', at: a.now, actor: a.customerId } },
      },
      { session: tx.session },
    );
    if (!done.matchedCount) throw new HttpError(409, 'order_changed_try_again');
    if (extra > 0) {
      await holdForJob(tx, { userId: a.customerId, jobId: order._id, amountKobo: extra, part: `extra:${order.version}` });
    }
  });
  return findOrder(d, a.customerId, a.jobId);
}
