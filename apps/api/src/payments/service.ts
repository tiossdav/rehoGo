import { assertKobo, MoneyError } from '@logistics/domain';
import { markPaidAndHold } from '../courier/service.ts';
import { type Database, withTransaction } from '../db.ts';
import { markShoppingPaid } from '../shopping/service.ts';
import { finishExternalRefund, startExternalRefund, topUp } from '../ledger/flows.ts';
import { col, type PaymentDoc, type RefundDoc } from '../schema.ts';
import { type OpayClient, OpayError } from './opay.ts';

const newReference = (prefix: string) => `${prefix}-${crypto.randomUUID().replaceAll('-', '')}`;

function positive(amountKobo: number) {
  assertKobo(amountKobo);
  if (amountKobo <= 0) throw new MoneyError('Amount must be above zero');
}

interface NewPayment {
  userId: string;
  amountKobo: number;
  purpose: 'top_up' | 'job';
  jobId?: string;
}

const describe = (a: NewPayment) => (a.purpose === 'job' ? 'Order payment' : 'Wallet top-up');

/** Records the payment before OPay hears of it, so no confirmation can arrive for an unknown order. */
async function open<T>(d: Database, a: NewPayment, ask: (reference: string) => Promise<{ result: T; save: Partial<PaymentDoc> }>) {
  positive(a.amountKobo);
  if (a.purpose === 'job' && !a.jobId) throw new Error('A job payment needs a jobId');
  const { payments } = col(d.db);
  const reference = newReference('pay');
  await payments.insertOne({
    _id: reference, userId: a.userId, purpose: a.purpose, jobId: a.jobId ?? null, amountKobo: a.amountKobo,
    status: 'created', orderNo: null, cashierUrl: null, note: null, refundedKobo: 0, creditedAt: null,
    createdAt: new Date(),
  });
  try {
    const { result, save } = await ask(reference);
    await payments.updateOne({ _id: reference, status: 'created' }, { $set: { ...save, status: 'pending' } });
    return { reference, ...result };
  } catch (err) {
    await payments.updateOne({ _id: reference, status: 'created' }, { $set: { status: 'failed', note: (err as Error).message } });
    throw err;
  }
}

/**
 * Starts a payment and returns the OPay page to send the customer to. Nothing is credited here.
 * The caller must take userId and the amount from the server (session, quote), never from the client.
 */
export function startPayment(d: Database, opay: OpayClient, a: NewPayment) {
  return open(d, a, async (reference) => {
    const order = await opay.createCheckout({ reference, amountKobo: a.amountKobo, userId: a.userId, description: describe(a) });
    return { result: { cashierUrl: order.cashierUrl }, save: { orderNo: order.orderNo, cashierUrl: order.cashierUrl } };
  });
}

/** Like startPayment, but returns an account number for the app to show instead of a web page. */
export function startBankTransfer(d: Database, opay: OpayClient, a: NewPayment) {
  return open(d, a, async (reference) => {
    const order = await opay.createBankTransfer({ reference, amountKobo: a.amountKobo, userId: a.userId, description: describe(a) });
    const next = order.nextAction;
    const stamp = Number(next.expiredTimestamp);
    const transfer = {
      accountNumber: next.transferAccountNumber,
      bankName: next.transferBankName,
      // The docs show seconds without saying so; accept milliseconds too.
      expiresAt: new Date(stamp < 1e12 ? stamp * 1000 : stamp),
    };
    return { result: { transfer }, save: { orderNo: order.orderNo, transfer } };
  });
}

/**
 * Asks OPay what really happened and records it. Safe to call any number of times, from the
 * callback, from the app on return, or from a scheduled sweep.
 */
export async function syncPayment(d: Database, opay: OpayClient, reference: string): Promise<PaymentDoc | null> {
  const { payments } = col(d.db);
  const payment = await payments.findOne({ _id: reference });
  if (!payment || payment.creditedAt) return payment;

  const remote = await opay.queryPayment(reference);

  if (remote.status === 'SUCCESS') {
    if (remote.amount.total !== payment.amountKobo || remote.amount.currency !== 'NGN') {
      await payments.updateOne(
        { _id: reference },
        { $set: { status: 'review', note: `OPay reports ${remote.amount.total} ${remote.amount.currency}` } },
      );
    } else {
      await withTransaction(d, async (tx) => {
        const claimed = await col(tx.db).payments.updateOne(
          { _id: reference, creditedAt: null },
          { $set: { status: 'success', creditedAt: new Date() } },
          { session: tx.session },
        );
        if (claimed.matchedCount === 0) return;
        await topUp(tx, { userId: payment.userId, amountKobo: payment.amountKobo, gatewayRef: reference });
        if (payment.purpose === 'job') {
          const jobId = payment.jobId!;
          // The job is a courier or a shopping order; each call ignores ids that are not its own.
          // Cancelled or already paid: the money simply stays in the customer's wallet.
          const order = { jobId, customerId: payment.userId, amountKobo: payment.amountKobo, part: reference };
          if (!(await markPaidAndHold(tx, order))) await markShoppingPaid(tx, order);
        }
      });
    }
  } else if (remote.status === 'FAIL' || remote.status === 'CLOSE') {
    await payments.updateOne(
      { _id: reference, creditedAt: null },
      { $set: { status: remote.status === 'FAIL' ? 'failed' : 'closed' } },
    );
  }
  return payments.findOne({ _id: reference });
}

/**
 * Sends money back through OPay (the wallet is the default refund route and needs no OPay call).
 * Card, transfer and USSD payments need `bank`; OPay wallet and bank account payments go back as they came.
 */
export async function refundViaOpay(
  d: Database,
  opay: OpayClient,
  a: {
    paymentId: string; amountKobo: number; from: 'held' | 'available';
    bank?: { bankCode: string; bankAccountNo: string };
  },
): Promise<RefundDoc> {
  positive(a.amountKobo);
  const reference = newReference('ref');

  // Reserve the money first, so it cannot also be spent or refunded twice.
  const refund = await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const claimed = await c.payments.findOneAndUpdate(
      { _id: a.paymentId, status: 'success' },
      { $inc: { refundedKobo: a.amountKobo } },
      { session: tx.session, returnDocument: 'after' },
    );
    if (!claimed) throw new MoneyError('Only a successful payment can be refunded');
    if (claimed.refundedKobo > claimed.amountKobo) throw new MoneyError('Refunds would exceed the payment');
    const doc: RefundDoc = {
      _id: reference, paymentId: a.paymentId, userId: claimed.userId, jobId: claimed.jobId,
      amountKobo: a.amountKobo, status: 'pending', note: null, createdAt: new Date(),
    };
    await c.refunds.insertOne(doc, { session: tx.session });
    await startExternalRefund(tx, {
      userId: doc.userId, refundId: reference, amountKobo: a.amountKobo, from: a.from, jobId: doc.jobId ?? undefined,
    });
    return doc;
  });

  try {
    const result = await opay.createRefund({
      reference, originalReference: a.paymentId, amountKobo: a.amountKobo, bank: a.bank,
    });
    return settleRefund(d, refund, result.orderStatus);
  } catch (err) {
    // A clear "no" from OPay releases the money. A timeout does not: it may have gone through.
    if (err instanceof OpayError) return settleRefund(d, refund, 'FAIL', err.message);
    return refund;
  }
}

export async function syncRefund(d: Database, opay: OpayClient, reference: string): Promise<RefundDoc | null> {
  const refund = await col(d.db).refunds.findOne({ _id: reference });
  if (!refund || refund.status !== 'pending') return refund;
  const remote = await opay.queryRefund(reference);
  return settleRefund(d, refund, remote.orderStatus);
}

async function settleRefund(d: Database, refund: RefundDoc, status: string, note?: string): Promise<RefundDoc> {
  if (status === 'SUCCESS' || status === 'FAIL') {
    const succeeded = status === 'SUCCESS';
    await withTransaction(d, async (tx) => {
      const c = col(tx.db);
      const claimed = await c.refunds.updateOne(
        { _id: refund._id, status: 'pending' },
        { $set: { status: succeeded ? 'success' : 'failed', note: note ?? null } },
        { session: tx.session },
      );
      if (claimed.matchedCount === 0) return;
      if (!succeeded) {
        await c.payments.updateOne({ _id: refund.paymentId }, { $inc: { refundedKobo: -refund.amountKobo } }, { session: tx.session });
      }
      await finishExternalRefund(tx, {
        userId: refund.userId, refundId: refund._id, amountKobo: refund.amountKobo, succeeded,
        jobId: refund.jobId ?? undefined,
      });
    });
  }
  return (await col(d.db).refunds.findOne({ _id: refund._id }))!;
}
