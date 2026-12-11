import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { type Database, disconnect } from '../db.ts';
import { balanceOf, platformAccounts, userWallet } from '../ledger/accounts.ts';
import { verifyBalances } from '../ledger/ledger.ts';
import { col } from '../schema.ts';
import { freshTestDb, resetTestData } from '../testing.ts';
import { callbackSignature, canonicalJson, createOpayClient } from './opay.ts';
import { refundViaOpay, startBankTransfer, startPayment, syncPayment, syncRefund } from './service.ts';

// A stand-in for OPay. It proves our logic, not that OPay behaves as documented.
const remote = { payStatus: 'SUCCESS', refundStatus: 'SUCCESS', amount: 280000, refundError: '', timeout: false };
const sent: { url: string; auth: string; body: string }[] = [];
const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  sent.push({ url, auth: (init!.headers as Record<string, string>).Authorization!, body: String(init!.body) });
  const reply = (data: unknown) => Response.json({ code: '00000', message: 'SUCCESSFUL', data });
  if (url.endsWith('cashier/create')) return reply({ orderNo: 'o1', cashierUrl: 'https://pay.test/x', status: 'INITIAL' });
  if (url.endsWith('payment/create'))
    return reply({ orderNo: 'o2', status: 'PENDING', nextAction: { transferAccountNumber: '0123456789', transferBankName: 'TEST BANK', expiredTimestamp: 1800000000 } });
  if (url.endsWith('cashier/status')) return reply({ status: remote.payStatus, amount: { total: remote.amount, currency: 'NGN' } });
  if (url.endsWith('refund/create') && remote.timeout) throw new Error('timeout');
  if (url.endsWith('refund/create') && remote.refundError) return Response.json({ code: remote.refundError, message: 'no' });
  return reply({ orderStatus: remote.refundStatus });
};

const config = {
  merchantId: 'm', publicKey: 'PUBLIC', secretKey: 'SECRET', baseUrl: 'https://testapi.example',
  returnUrl: 'https://r', callbackUrl: 'https://c/webhooks/opay',
};
const opay = createOpayClient(config, fakeFetch);

let d: Database;
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let base: string;
beforeAll(async () => {
  d = await freshTestDb();
  server = createApp(d, { authSecret: 'x'.repeat(32), sendSms: async () => {}, opay }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await disconnect(d);
});
beforeEach(async () => {
  await resetTestData(d);
  Object.assign(remote, { payStatus: 'SUCCESS', refundStatus: 'SUCCESS', amount: 280000, refundError: '', timeout: false });
  sent.length = 0;
});

const start = (purpose: 'top_up' | 'job' = 'top_up') =>
  startPayment(d, opay, { userId: 'u1', amountKobo: 280000, purpose, jobId: purpose === 'job' ? 'job-1' : undefined });

// Just enough of an unpaid order for a payment to attach to: one courier, one shopping.
const unpaid = (_id: string) => ({ _id, customerId: 'u1', status: 'draft', history: [], price: { totalKobo: 280000 } }) as any;

async function wallet() {
  const w = await userWallet(d.db, 'u1');
  return { available: await balanceOf(d.db, w.available), held: await balanceOf(d.db, w.held) };
}

function callback(reference: string, secret = 'SECRET') {
  const payload = {
    amount: '280000', currency: 'NGN', reference, refunded: false, status: 'SUCCESS',
    timestamp: '2026-12-08T10:00:00Z', token: 't', transactionId: 't',
  };
  return fetch(`${base}/webhooks/opay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload, sha512: callbackSignature(payload, secret), type: 'transaction-status' }),
  });
}

describe('signing', () => {
  it('sorts keys at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
  it('signs the documented callback template with HMAC-SHA3-512', () => {
    const p = { amount: '1', currency: 'NGN', reference: 'r', refunded: true, status: 'SUCCESS', timestamp: 'ts', transactionId: 'x' };
    const text = '{Amount:"1",Currency:"NGN",Reference:"r",Refunded:t,Status:"SUCCESS",Timestamp:"ts",Token:"",TransactionID:"x"}';
    expect(callbackSignature(p, 'k')).toBe(createHmac('sha3-512', 'k').update(text).digest('hex'));
  });
  it('sends the public key to create, and a body signature to query', async () => {
    const p = await start();
    await syncPayment(d, opay, p.reference);
    expect(sent[0]!.auth).toBe('Bearer PUBLIC');
    expect(sent[1]!.auth).toBe(`Bearer ${createHmac('sha512', 'SECRET').update(sent[1]!.body).digest('hex')}`);
  });
});

describe('payments', () => {
  it('credits nothing until OPay confirms', async () => {
    remote.payStatus = 'PENDING';
    const p = await start();
    expect((await syncPayment(d, opay, p.reference))!.status).toBe('pending');
    expect(await wallet()).toEqual({ available: 0, held: 0 });
  });

  it('a job payment ends up held, once, even with many callbacks at the same time', async () => {
    await col(d.db).jobs.insertOne(unpaid('job-1'));
    const p = await start('job');
    const replies = await Promise.all(Array.from({ length: 6 }, () => callback(p.reference)));
    expect(replies.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(await wallet()).toEqual({ available: 0, held: 280000 });
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('rejects a forged callback', async () => {
    const p = await start();
    expect((await callback(p.reference, 'WRONG')).status).toBe(401);
    expect(await wallet()).toEqual({ available: 0, held: 0 });
  });

  it('does not trust a signed callback when OPay says the payment failed', async () => {
    remote.payStatus = 'FAIL';
    const p = await start();
    await callback(p.reference);
    expect((await col(d.db).payments.findOne({ _id: p.reference }))!.status).toBe('failed');
    expect(await wallet()).toEqual({ available: 0, held: 0 });
  });

  it('holds back a payment whose amount does not match', async () => {
    remote.amount = 100;
    const p = await start();
    expect((await syncPayment(d, opay, p.reference))!.status).toBe('review');
    expect(await wallet()).toEqual({ available: 0, held: 0 });
  });
});

describe('bank transfer in the app', () => {
  it('returns account details, signs the request, and credits only after OPay confirms', async () => {
    remote.payStatus = 'PENDING';
    await col(d.db).shopping.insertOne(unpaid('job-t'));
    const p = await startBankTransfer(d, opay, { userId: 'u1', amountKobo: 280000, purpose: 'job', jobId: 'job-t' });
    expect(p.transfer).toEqual({ accountNumber: '0123456789', bankName: 'TEST BANK', expiresAt: new Date(1800000000000) });
    expect(sent[0]!.auth).toBe(`Bearer ${createHmac('sha512', 'SECRET').update(sent[0]!.body).digest('hex')}`);
    expect(JSON.parse(sent[0]!.body).payMethod).toBe('BankTransfer');
    await syncPayment(d, opay, p.reference);
    expect(await wallet()).toEqual({ available: 0, held: 0 });
    remote.payStatus = 'SUCCESS';
    await syncPayment(d, opay, p.reference);
    expect(await wallet()).toEqual({ available: 0, held: 280000 });
    expect((await col(d.db).shopping.findOne({ _id: 'job-t' }))!.status).toBe('matching');
  });
});

describe('refunds through OPay', () => {
  async function paid() {
    const p = await start();
    await syncPayment(d, opay, p.reference);
    return p.reference;
  }
  const refund = (paymentId: string, amountKobo = 280000) =>
    refundViaOpay(d, opay, { paymentId, amountKobo, from: 'available' });

  it('sends the money out', async () => {
    expect((await refund(await paid())).status).toBe('success');
    expect((await wallet()).available).toBe(0);
    expect(await balanceOf(d.db, (await platformAccounts(d.db)).gateway)).toBe(0);
  });

  it('keeps the money in the wallet when OPay refuses', async () => {
    remote.refundError = '02001';
    expect((await refund(await paid())).status).toBe('failed');
    expect((await wallet()).available).toBe(280000);
  });

  it('keeps the money reserved after a timeout, until OPay answers', async () => {
    const id = await paid();
    remote.timeout = true;
    const r = await refund(id);
    expect(r.status).toBe('pending');
    expect((await wallet()).available).toBe(0);
    expect((await syncRefund(d, opay, r._id))!.status).toBe('success');
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('never refunds more than was paid', async () => {
    const id = await paid();
    await refund(id, 200000);
    await expect(refund(id, 100000)).rejects.toThrow('exceed');
  });
});
