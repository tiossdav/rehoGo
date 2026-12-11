import { Router } from 'express';
import { currentUser, requireUser } from '../auth/middleware.ts';
import type { AuthDeps } from '../auth/service.ts';
import { body, HttpError } from '../http.ts';
import { balanceOf, userWallet } from '../ledger/accounts.ts';
import type { OpayClient } from '../payments/opay.ts';
import { startBankTransfer, startPayment, syncPayment } from '../payments/service.ts';
import { col, type PaymentDoc } from '../schema.ts';

/** Safety limits so a typo cannot create an absurd order. Not approved business policy. */
const TOP_UP_LIMITS = { minKobo: 100_00, maxKobo: 500_000_00 };

const publicPayment = (p: PaymentDoc) => ({
  reference: p._id, status: p.status, amountKobo: p.amountKobo, purpose: p.purpose,
  cashierUrl: p.cashierUrl, transfer: p.transfer ?? null, createdAt: p.createdAt,
});

export function walletRoutes(deps: AuthDeps, opay?: OpayClient) {
  const r = Router();
  const signedIn = requireUser(deps);
  const needOpay = () => {
    if (!opay) throw new HttpError(503, 'payments_not_configured');
    return opay;
  };

  r.get('/wallet', signedIn, async (_req, res) => {
    const db = deps.d.db;
    const w = await userWallet(db, currentUser(res)._id);
    res.json({
      availableKobo: await balanceOf(db, w.available),
      heldKobo: await balanceOf(db, w.held),
      promoKobo: await balanceOf(db, w.promo),
    });
  });

  r.get('/wallet/transactions', signedIn, async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const w = await userWallet(deps.d.db, currentUser(res)._id);
    const journals = await col(deps.d.db).journals
      .find({ 'entries.accountId': { $in: [w.available, w.held, w.promo] } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
    res.json({
      transactions: journals.map((j) => {
        const change = (id: string) => j.entries.find((e) => e.accountId === id)?.amountKobo ?? 0;
        return {
          id: j._id, kind: j.kind, jobId: j.jobId, createdAt: j.createdAt,
          availableChangeKobo: change(w.available), heldChangeKobo: change(w.held), promoChangeKobo: change(w.promo),
        };
      }),
    });
  });

  r.post('/wallet/top-ups', signedIn, async (req, res) => {
    const { amountKobo, method } = body(req);
    if (
      typeof amountKobo !== 'number' || !Number.isSafeInteger(amountKobo) || amountKobo % 100 !== 0 ||
      amountKobo < TOP_UP_LIMITS.minKobo || amountKobo > TOP_UP_LIMITS.maxKobo
    ) {
      throw new HttpError(400, 'invalid_amount');
    }
    if (method !== 'checkout' && method !== 'transfer') throw new HttpError(400, 'invalid_method');
    const start = method === 'transfer' ? startBankTransfer : startPayment;
    const { reference } = await start(deps.d, needOpay(), { userId: currentUser(res)._id, amountKobo, purpose: 'top_up' });
    res.status(201).json(publicPayment((await col(deps.d.db).payments.findOne({ _id: reference }))!));
  });

  // The app polls this while waiting. Only the owner can see a payment.
  r.get('/payments/:reference', signedIn, async (req, res) => {
    const filter = { _id: String(req.params.reference), userId: currentUser(res)._id };
    let payment = await col(deps.d.db).payments.findOne(filter);
    if (!payment) throw new HttpError(404, 'not_found');
    if (opay && payment.status === 'pending') {
      // If OPay cannot be reached, show what we know rather than failing.
      payment = (await syncPayment(deps.d, opay, payment._id).catch(() => null)) ?? payment;
    }
    res.json(publicPayment(payment));
  });

  return r;
}
