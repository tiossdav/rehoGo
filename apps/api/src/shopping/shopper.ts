import { assertTransition, checkPurchase, type ShoppingState } from '@logistics/domain';
import type { SendSms } from '../auth/sms.ts';
import { type Database, withTransaction } from '../db.ts';
import { HttpError } from '../http.ts';
import { cancelShoppingMoney, fundShopper, refundToWallet, settleShopping } from '../ledger/flows.ts';
import { CODE_TRIES } from '../partner/jobs.ts';
import { col } from '../schema.ts';
import type { ShoppingDoc, ShoppingItem } from './types.ts';

/* The shopper's side, and the two things Finance and Operations do to a shopping order. */

/** Proposed (PRD P17). */
export const APPROVAL_LIFETIME_MS = 5 * 60_000;
export const SHOPPER_ACTIVE: ShoppingState[] = ['assigned', 'shopping', 'awaiting_approval', 'on_the_way', 'at_dropoff'];

export async function activeOrder(d: Database, partnerId: string): Promise<ShoppingDoc> {
  const order = await col(d.db).shopping.findOne({ partnerId, status: { $in: SHOPPER_ACTIVE } });
  if (!order) throw new HttpError(404, 'no_active_job');
  return order;
}

const spent = (o: ShoppingDoc) => o.items.reduce((sum, i) => sum + (i.priceKobo ?? 0), 0);

/** Applies a change only if nothing else changed the order in the meantime. */
async function change(d: Database, order: ShoppingDoc, set: Partial<ShoppingDoc>, statuses: ShoppingState[] = [], actor = order.partnerId!) {
  const history = statuses.map((status) => ({ status, at: new Date(), actor }));
  let from = order.status;
  for (const to of statuses) {
    assertTransition('shopping', from, to);
    from = to;
  }
  const next = await col(d.db).shopping.findOneAndUpdate(
    { _id: order._id, version: order.version },
    { $set: { ...set, status: from }, $inc: { version: 1 }, $push: { history: { $each: history } } },
    { returnDocument: 'after' },
  );
  if (!next) throw new HttpError(409, 'order_changed_try_again');
  return next;
}

function pendingItem(order: ShoppingDoc, itemId: string): ShoppingItem {
  if (order.status !== 'shopping') throw new HttpError(409, 'wrong_step');
  const item = order.items.find((i) => i.id === itemId && i.status === 'pending');
  if (!item) throw new HttpError(404, 'no_such_pending_item');
  return item;
}

const replace = (order: ShoppingDoc, item: ShoppingItem) => order.items.map((i) => (i.id === item.id ? item : i));

export async function buyItem(
  d: Database,
  a: { partnerId: string; itemId: string; priceKobo: number; photoId: string; substituteName: string | null },
) {
  const order = await activeOrder(d, a.partnerId);
  const item = pendingItem(order, a.itemId);
  if (a.substituteName) {
    if (item.substitution === 'none') throw new HttpError(409, 'substitution_not_allowed');
    const agreed = item.approved?.substituteName === a.substituteName && a.priceKobo <= item.approved.priceKobo;
    if (item.substitution === 'ask' && !agreed) throw new HttpError(409, 'needs_approval');
  }
  const verdict = checkPurchase({
    spentSoFarKobo: spent(order), priceKobo: a.priceKobo,
    authorisedLimitKobo: order.price.authorisedLimitKobo, approvedExtraKobo: order.approvedExtraKobo,
  });
  if (verdict !== 'ok') throw new HttpError(409, 'needs_approval');
  // Approved but not yet sent: the shopper waits for Finance.
  if (spent(order) + a.priceKobo > order.floatSentKobo) throw new HttpError(409, 'waiting_for_float');
  return change(d, order, {
    items: replace(order, {
      ...item, status: 'bought', priceKobo: a.priceKobo, photoId: a.photoId,
      ...(a.substituteName ? { substituteName: a.substituteName } : {}),
    }),
  });
}

export async function markUnavailable(d: Database, partnerId: string, itemId: string) {
  const order = await activeOrder(d, partnerId);
  const item = pendingItem(order, itemId);
  return change(d, order, { items: replace(order, { ...item, status: 'unavailable' }) });
}

export async function askCustomer(
  d: Database,
  a: { partnerId: string; itemId: string; priceKobo: number; substituteName: string | null; now: Date },
) {
  const order = await activeOrder(d, a.partnerId);
  const item = pendingItem(order, a.itemId);
  if (a.substituteName && item.substitution === 'none') throw new HttpError(409, 'substitution_not_allowed');
  const expiresAt = new Date(a.now.getTime() + APPROVAL_LIFETIME_MS);
  return change(
    d, order,
    { approval: { itemId: item.id, priceKobo: a.priceKobo, substituteName: a.substituteName, expiresAt } },
    ['awaiting_approval'],
  );
}

/** PRD P9: no answer in time means the item is not bought. Called by the background loop. */
export async function expireApprovals(d: Database, now: Date) {
  for await (const order of col(d.db).shopping.find({ status: 'awaiting_approval', 'approval.expiresAt': { $lte: now } })) {
    const items = order.items.map((i): ShoppingItem => (i.id === order.approval!.itemId ? { ...i, status: 'unavailable' } : i));
    // If someone else changed the order first, the next pass looks again.
    await change(d, order, { items, approval: null }, ['shopping'], 'system').catch((err) => {
      if (!(err instanceof HttpError)) throw err;
    });
  }
}

/** All items resolved: the receipts go in, and the shopper sets off. */
export async function finishShopping(d: Database, sendSms: SendSms, a: { partnerId: string; receiptIds: string[] }) {
  const order = await activeOrder(d, a.partnerId);
  if (order.status !== 'shopping') throw new HttpError(409, 'wrong_step');
  if (order.items.some((i) => i.status === 'pending')) throw new HttpError(409, 'items_still_pending');
  if (spent(order) === 0) throw new HttpError(409, 'nothing_bought_contact_support');
  const next = await change(
    d, order,
    // PRD P11: item photos stand in for a missing receipt, but someone should look.
    { receiptIds: a.receiptIds, needsReview: a.receiptIds.length === 0 },
    ['receipt_verified', 'on_the_way'],
  );
  await sendSms(next.receiver.phone, `Your shopping is on the way. Give the shopper code ${next.deliveryCode} only when you receive it.`)
    .catch((err) => console.error('Delivery code SMS failed', err));
  return next;
}

export async function arriveAtDropoff(d: Database, partnerId: string) {
  const order = await activeOrder(d, partnerId);
  if (order.status !== 'on_the_way') throw new HttpError(409, 'wrong_step');
  return change(d, order, {}, ['at_dropoff']);
}

/** The code confirms delivery. Only then are fees paid out and unused money returned. */
export async function deliver(d: Database, partnerId: string, a: { code: string; photoId: string }) {
  const { shopping } = col(d.db);
  const order = await shopping.findOneAndUpdate(
    { partnerId, status: 'at_dropoff', codeTries: { $lt: CODE_TRIES } },
    { $inc: { codeTries: 1 } },
  );
  if (!order) {
    const locked = await shopping.findOne({ partnerId, status: 'at_dropoff' });
    throw locked ? new HttpError(423, 'code_locked_contact_support') : new HttpError(409, 'wrong_step');
  }
  if (order.deliveryCode !== a.code) throw new HttpError(400, 'wrong_code');

  await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    assertTransition('shopping', 'at_dropoff', 'delivered');
    assertTransition('shopping', 'delivered', 'reconciled');
    const now = new Date();
    const done = await c.shopping.updateOne(
      { _id: order._id, status: 'at_dropoff' },
      {
        $set: { status: 'reconciled', deliveryPhotoId: a.photoId },
        $push: { history: { $each: [{ status: 'delivered', at: now, actor: partnerId }, { status: 'reconciled', at: now, actor: 'system' }] } },
      },
      { session: tx.session },
    );
    if (!done.matchedCount) throw new HttpError(409, 'wrong_step');
    await c.partners.updateOne({ _id: partnerId, activeJobId: order._id }, { $set: { activeJobId: null } }, { session: tx.session });
    await settleShopping(tx, {
      customerId: order.customerId, shopperId: partnerId, jobId: order._id,
      floatFundedKobo: order.floatSentKobo, itemsActualKobo: spent(order),
      feesKobo: order.price.serviceFeeKobo + order.price.deliveryFeeKobo, shopperEarningKobo: order.partnerEarningKobo!,
    });
    // Extra the customer paid that never reached the shopper.
    const unsent = order.price.authorisedLimitKobo + order.approvedExtraKobo - order.floatSentKobo;
    if (unsent > 0) await refundToWallet(tx, { userId: order.customerId, jobId: order._id, refundId: 'unsent', amountKobo: unsent });
  });
  return (await shopping.findOne({ _id: order._id }))!;
}

/** Only before the float is sent, so no money is in the shopper's hands. */
export async function release(d: Database, partnerId: string, reason: string) {
  const order = await activeOrder(d, partnerId);
  if (order.status !== 'assigned') throw new HttpError(409, 'cannot_release_now');
  assertTransition('shopping', 'assigned', 'matching');
  await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const now = new Date();
    const done = await c.shopping.updateOne(
      { _id: order._id, status: 'assigned', version: order.version },
      {
        $set: { status: 'matching' }, $inc: { version: 1 },
        $unset: { partnerId: '', partnerEarningKobo: '', deliveryCode: '', codeTries: '' },
        $push: { history: { status: 'matching', at: now, actor: partnerId } },
      },
      { session: tx.session },
    );
    if (!done.matchedCount) throw new HttpError(409, 'cannot_release_now');
    await c.partners.updateOne({ _id: partnerId }, { $set: { activeJobId: null } }, { session: tx.session });
    await c.audit.insertOne(
      { actorId: partnerId, actorRole: 'shopper', action: 'release_job', target: order._id, before: 'assigned', after: reason, createdAt: now },
      { session: tx.session },
    );
  });
}

export const floatDue = (o: ShoppingDoc) => o.price.authorisedLimitKobo + o.approvedExtraKobo - o.floatSentKobo;

/**
 * Finance has sent money to the shopper outside this system, and records it here.
 * `amountKobo` must equal what is due, so a repeated click cannot record it twice.
 */
export async function recordFloatSent(
  d: Database,
  a: { jobId: string; amountKobo: number; reference: string; actor: { id: string; role: string } },
) {
  await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const order = await c.shopping.findOne({ _id: a.jobId }, { session: tx.session });
    if (!order || !['assigned', 'shopping', 'awaiting_approval'].includes(order.status)) throw new HttpError(409, 'no_float_due');
    if (floatDue(order) <= 0 || a.amountKobo !== floatDue(order)) throw new HttpError(409, 'amount_is_not_what_is_due');
    const starting = order.status === 'assigned';
    if (starting) assertTransition('shopping', 'assigned', 'shopping');
    const now = new Date();
    const done = await c.shopping.updateOne(
      { _id: order._id, version: order.version },
      {
        $inc: { version: 1, floatSentKobo: a.amountKobo },
        ...(starting ? { $set: { status: 'shopping' }, $push: { history: { status: 'shopping', at: now, actor: a.actor.id } } } : {}),
      },
      { session: tx.session },
    );
    if (!done.matchedCount) throw new HttpError(409, 'order_changed_try_again');
    await fundShopper(tx, {
      customerId: order.customerId, shopperId: order.partnerId!, jobId: order._id,
      amountKobo: a.amountKobo, part: `sent:${order.floatSentKobo}`,
    });
    await c.audit.insertOne(
      {
        actorId: a.actor.id, actorRole: a.actor.role, action: 'float_sent', target: order._id,
        before: null, after: { amountKobo: a.amountKobo, reference: a.reference }, createdAt: now,
      },
      { session: tx.session },
    );
  });
}

/**
 * Operations ends an order on which nothing was bought. The customer gets everything back.
 * If float was sent, the admin must confirm the shopper has returned it.
 */
export async function adminCancel(
  d: Database,
  a: { jobId: string; reason: string; floatReturned: boolean; actor: { id: string; role: string } },
) {
  await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const order = await c.shopping.findOne({ _id: a.jobId }, { session: tx.session });
    if (!order || !['assigned', 'shopping', 'awaiting_approval'].includes(order.status) || spent(order) > 0) {
      throw new HttpError(409, 'cannot_cancel_now');
    }
    if (order.floatSentKobo > 0 && !a.floatReturned) throw new HttpError(409, 'float_must_be_returned_first');
    assertTransition('shopping', order.status, 'cancelled');
    const now = new Date();
    const done = await c.shopping.updateOne(
      { _id: order._id, version: order.version },
      { $set: { status: 'cancelled', approval: null }, $inc: { version: 1 }, $push: { history: { status: 'cancelled', at: now, actor: a.actor.id } } },
      { session: tx.session },
    );
    if (!done.matchedCount) throw new HttpError(409, 'order_changed_try_again');
    await c.partners.updateOne({ _id: order.partnerId!, activeJobId: order._id }, { $set: { activeJobId: null } }, { session: tx.session });
    await cancelShoppingMoney(tx, {
      customerId: order.customerId, shopperId: order.partnerId!, jobId: order._id,
      floatSentKobo: order.floatSentKobo,
      heldKobo: order.price.totalKobo + order.approvedExtraKobo - order.floatSentKobo,
    });
    await c.audit.insertOne(
      { actorId: a.actor.id, actorRole: a.actor.role, action: 'cancel_shopping', target: order._id, before: order.status, after: a.reason, createdAt: now },
      { session: tx.session },
    );
  });
}
