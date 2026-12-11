import { assertTransition, type CourierSettings, type ParcelSize, quoteCourier, validateCourierSettings } from '@logistics/domain';
import { type Database, type Tx, withTransaction } from '../db.ts';
import { HttpError } from '../http.ts';
import { holdForJob, refundToWallet } from '../ledger/flows.ts';
import type { OpayClient } from '../payments/opay.ts';
import { startBankTransfer, startPayment } from '../payments/service.ts';
import { col, type JobDoc, type Place, type QuoteDoc } from '../schema.ts';
import type { Distance } from './distance.ts';

const PRICING_KEY = 'courier_pricing';
/** Proposed, not yet approved. */
const QUOTE_LIFETIME_MS = 15 * 60_000;

export interface CourierDeps {
  d: Database;
  distance: Distance;
  now?: () => Date;
}
const clock = (deps: { now?: () => Date }) => deps.now?.() ?? new Date();

export async function getPricing(d: Database): Promise<CourierSettings | null> {
  const row = await col(d.db).settings.findOne({ _id: PRICING_KEY });
  return (row?.value as CourierSettings | undefined) ?? null;
}

export async function setPricing(d: Database, value: CourierSettings, actor: { id: string | null; role: string }) {
  validateCourierSettings(value);
  const before = await getPricing(d);
  await col(d.db).settings.updateOne(
    { _id: PRICING_KEY },
    { $set: { value, updatedBy: actor.id, updatedAt: new Date() } },
    { upsert: true },
  );
  await col(d.db).audit.insertOne({
    actorId: actor.id, actorRole: actor.role, action: 'set_courier_pricing', target: PRICING_KEY,
    before, after: value, createdAt: new Date(),
  });
}

export async function createQuote(
  deps: CourierDeps,
  a: { customerId: string; pickup: Place; dropoff: Place; size: ParcelSize },
): Promise<QuoteDoc> {
  const pricing = await getPricing(deps.d);
  if (!pricing) throw new HttpError(503, 'pricing_not_set');
  const distanceKm = await deps.distance(a.pickup, a.dropoff);
  if (distanceKm < 0.1) throw new HttpError(400, 'pickup_and_dropoff_too_close');
  const quote: QuoteDoc = {
    _id: crypto.randomUUID(), ...a, distanceKm,
    price: quoteCourier(pricing, distanceKm, a.size),
    expiresAt: new Date(clock(deps).getTime() + QUOTE_LIFETIME_MS),
  };
  await col(deps.d.db).quotes.insertOne(quote);
  return quote;
}

/** The price comes from the stored quote, never from the client. One quote makes one order. */
export async function createOrder(
  deps: CourierDeps,
  a: { customerId: string; quoteId: string; receiver: { name: string; phone: string }; description: string },
): Promise<JobDoc> {
  const now = clock(deps);
  return withTransaction(deps.d, async (tx) => {
    const c = col(tx.db);
    const quote = await c.quotes.findOneAndDelete(
      { _id: a.quoteId, customerId: a.customerId, expiresAt: { $gt: now } },
      { session: tx.session },
    );
    if (!quote) throw new HttpError(409, 'quote_expired_or_used');
    const job: JobDoc = {
      _id: crypto.randomUUID(), kind: 'courier', customerId: a.customerId, status: 'draft',
      history: [{ status: 'draft', at: now, actor: a.customerId }],
      pickup: quote.pickup, dropoff: quote.dropoff, size: quote.size, distanceKm: quote.distanceKm,
      price: quote.price, receiver: a.receiver, description: a.description, paidAt: null, createdAt: now,
    };
    await c.jobs.insertOne(job, { session: tx.session });
    return job;
  });
}

export async function findOrder(d: Database, customerId: string, id: string): Promise<JobDoc> {
  const job = await col(d.db).jobs.findOne({ _id: id, customerId });
  if (!job) throw new HttpError(404, 'not_found');
  return job;
}

/**
 * draft → paid → matching, and the money held, all in the caller's transaction.
 * Returns false if the order is no longer waiting for payment (already paid, or cancelled).
 */
export async function markPaidAndHold(
  tx: Tx,
  a: { jobId: string; customerId: string; amountKobo: number; part: string },
): Promise<boolean> {
  assertTransition('courier', 'draft', 'paid');
  assertTransition('courier', 'paid', 'matching');
  const now = new Date();
  const claimed = await col(tx.db).jobs.updateOne(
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

export async function payFromWallet(d: Database, customerId: string, jobId: string): Promise<JobDoc> {
  const job = await findOrder(d, customerId, jobId);
  await withTransaction(d, async (tx) => {
    const paid = await markPaidAndHold(tx, { jobId, customerId, amountKobo: job.price.totalKobo, part: 'wallet' });
    if (!paid) throw new HttpError(409, 'order_not_awaiting_payment');
  });
  return findOrder(d, customerId, jobId);
}

/** Pay through OPay. Asking twice returns the same open payment, so nobody is charged twice by a double tap. */
export async function payWithOpay(
  d: Database,
  opay: OpayClient,
  a: { customerId: string; jobId: string; method: 'checkout' | 'transfer' },
) {
  const job = await findOrder(d, a.customerId, a.jobId);
  if (job.status !== 'draft') throw new HttpError(409, 'order_not_awaiting_payment');
  const { payments } = col(d.db);
  const open = await payments.findOne({
    jobId: job._id, status: 'pending', createdAt: { $gt: new Date(Date.now() - 25 * 60_000) },
    ...(a.method === 'transfer' ? { transfer: { $exists: true } } : { cashierUrl: { $ne: null } }),
  });
  if (open) return open;
  const start = a.method === 'transfer' ? startBankTransfer : startPayment;
  const { reference } = await start(d, opay, {
    userId: a.customerId, amountKobo: job.price.totalKobo, purpose: 'job', jobId: job._id,
  });
  return (await payments.findOne({ _id: reference }))!;
}

/**
 * Free cancellation with a full refund, only while no rider is assigned.
 * Fees after assignment are not decided yet, so later states cannot be cancelled here.
 */
export async function cancelOrder(d: Database, customerId: string, jobId: string): Promise<JobDoc> {
  await findOrder(d, customerId, jobId);
  await withTransaction(d, async (tx) => {
    const now = new Date();
    const before = await col(tx.db).jobs.findOneAndUpdate(
      { _id: jobId, customerId, status: { $in: ['draft', 'matching', 'no_partner'] } },
      { $set: { status: 'cancelled' }, $push: { history: { status: 'cancelled', at: now, actor: customerId } } },
      { session: tx.session, returnDocument: 'before' },
    );
    if (!before) throw new HttpError(409, 'cannot_cancel_now');
    assertTransition('courier', before.status, 'cancelled');
    if (before.paidAt) {
      await refundToWallet(tx, { userId: customerId, jobId, refundId: 'cancel', amountKobo: before.price.totalKobo });
    }
  });
  return findOrder(d, customerId, jobId);
}
