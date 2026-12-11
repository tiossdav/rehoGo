import type { AddressInfo } from 'node:net';
import { naira } from '@logistics/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { type Database, disconnect, withTransaction } from '../db.ts';
import { topUp } from '../ledger/flows.ts';
import { verifyBalances } from '../ledger/ledger.ts';
import { createOpayClient } from '../payments/opay.ts';
import { syncPayment } from '../payments/service.ts';
import { col } from '../schema.ts';
import { freshTestDb, resetTestData } from '../testing.ts';
import { estimatedDistance } from './distance.ts';
import { setPricing } from './service.ts';

let amount = 280000;
let creates = 0;
const opay = createOpayClient(
  { merchantId: 'm', publicKey: 'p', secretKey: 's', baseUrl: 'https://testapi.example', returnUrl: 'https://r', callbackUrl: 'https://c' },
  async (url) => {
    if (String(url).endsWith('create')) creates++;
    return Response.json({ code: '00000', data: { orderNo: 'o', cashierUrl: 'https://pay.test/x', status: 'SUCCESS', amount: { total: amount, currency: 'NGN' } } });
  },
);

let d: Database;
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let base: string;
const codes: string[] = [];

beforeAll(async () => {
  d = await freshTestDb();
  server = createApp(d, {
    authSecret: 'x'.repeat(32), opay, distance: async () => 14.2,
    sendSms: async (_p, m) => { codes.push(/\d{6}/.exec(m)![0]); },
  }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.close(); await disconnect(d); });
beforeEach(async () => {
  await resetTestData(d);
  amount = 280000;
  creates = 0;
  await setPricing(d, {
    distanceBands: [{ upToKm: 20, feeKobo: naira(2600) }, { upToKm: null, feeKobo: naira(3500) }],
    parcelMultiplierBps: { small: 8000, medium: 10000, large: 13000, xlarge: 16000 },
    bookingFeeKobo: naira(200),
  }, { id: null, role: 'test' });
});

async function call(method: string, path: string, token?: string, data?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { status: res.status, body: (await res.json()) as any };
}

let phone = 8030000000;
async function customer(walletNaira = 0) {
  const number = `0${++phone}`;
  await call('POST', '/auth/code', undefined, { phone: number });
  const { body } = await call('POST', '/auth/verify', undefined, { phone: number, code: codes.at(-1) });
  if (walletNaira) await withTransaction(d, (tx) => topUp(tx, { userId: body.user.id, amountKobo: naira(walletNaira), gatewayRef: number }));
  return { token: body.token as string, id: body.user.id as string };
}

const yaba = { lat: 6.5095, lng: 3.3711, address: 'Yaba' };
const lekki = { lat: 6.4478, lng: 3.4723, address: '5 Admiralty Way, Lekki Phase 1' };
const quote = (token: string) => call('POST', '/courier/quotes', token, { pickup: yaba, dropoff: lekki, size: 'medium' });
const details = (quoteId: string) => ({
  quoteId, receiver: { name: 'Chidinma Okafor', phone: '08055555555' }, description: 'Documents', noProhibitedItems: true,
});
async function order(token: string) {
  const q = await quote(token);
  return (await call('POST', '/courier/orders', token, details(q.body.quoteId))).body;
}
const wallet = async (token: string) => (await call('GET', '/wallet', token)).body;
const act = (token: string, id: string, action: string, data: unknown = {}) =>
  call('POST', `/courier/orders/${id}/${action}`, token, data);

describe('quote and book', () => {
  it('prices the brief sample at ₦2,800', async () => {
    const a = await customer();
    const q = await quote(a.token);
    expect(q.status).toBe(201);
    expect(q.body.price.totalKobo).toBe(naira(2800));
  });

  it('refuses places outside Lagos', async () => {
    const a = await customer();
    const abuja = { lat: 9.07, lng: 7.4, address: 'Abuja' };
    const q = await call('POST', '/courier/quotes', a.token, { pickup: yaba, dropoff: abuja, size: 'small' });
    expect(q.body.error).toBe('dropoff_outside_lagos');
  });

  it('a quote makes one order, only for the person who asked, and ignores any price sent', async () => {
    const a = await customer();
    const b = await customer();
    const q = await quote(a.token);
    expect((await call('POST', '/courier/orders', b.token, details(q.body.quoteId))).status).toBe(409);
    const made = await call('POST', '/courier/orders', a.token, { ...details(q.body.quoteId), price: { totalKobo: 100 } });
    expect(made.body.price.totalKobo).toBe(naira(2800));
    expect((await call('POST', '/courier/orders', a.token, details(q.body.quoteId))).status).toBe(409);
  });

  it("hides one customer's order from another", async () => {
    const a = await customer(5000);
    const b = await customer(5000);
    const o = await order(a.token);
    expect((await call('GET', `/courier/orders/${o.id}`, b.token)).status).toBe(404);
    for (const action of ['pay', 'cancel']) expect((await act(b.token, o.id, action, { method: 'wallet' })).status).toBe(404);
  });
});

describe('pay', () => {
  it('no rider search before payment; paying holds the money and starts it', async () => {
    const a = await customer(5000);
    const o = await order(a.token);
    expect(o.status).toBe('draft');
    const paid = await act(a.token, o.id, 'pay', { method: 'wallet' });
    expect(paid.body.order.status).toBe('matching');
    expect(await wallet(a.token)).toMatchObject({ availableKobo: naira(2200), heldKobo: naira(2800) });
  });

  it('says so when the wallet is short, and leaves the order unpaid', async () => {
    const a = await customer(1000);
    const o = await order(a.token);
    expect((await act(a.token, o.id, 'pay', { method: 'wallet' })).status).toBe(402);
    expect((await call('GET', `/courier/orders/${o.id}`, a.token)).body.status).toBe('draft');
  });

  it('charges once when pay is tapped many times together', async () => {
    const a = await customer(20000);
    const o = await order(a.token);
    const results = await Promise.all(Array.from({ length: 6 }, () => act(a.token, o.id, 'pay', { method: 'wallet' })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await wallet(a.token)).toMatchObject({ heldKobo: naira(2800) });
  });

  it('an OPay payment holds the money and starts the search', async () => {
    const a = await customer();
    const o = await order(a.token);
    const first = await act(a.token, o.id, 'pay', { method: 'checkout' });
    const again = await act(a.token, o.id, 'pay', { method: 'checkout' });
    expect(again.body.payment.reference).toBe(first.body.payment.reference);
    expect(creates).toBe(1);
    await syncPayment(d, opay, first.body.payment.reference);
    expect((await call('GET', `/courier/orders/${o.id}`, a.token)).body.status).toBe('matching');
    expect(await wallet(a.token)).toMatchObject({ availableKobo: 0, heldKobo: naira(2800) });
  });

  it('money arriving for a cancelled order stays in the wallet', async () => {
    const a = await customer();
    const o = await order(a.token);
    const p = await act(a.token, o.id, 'pay', { method: 'checkout' });
    await act(a.token, o.id, 'cancel');
    await syncPayment(d, opay, p.body.payment.reference);
    expect(await wallet(a.token)).toMatchObject({ availableKobo: naira(2800), heldKobo: 0 });
    expect((await col(d.db).jobs.findOne({ _id: o.id }))!.status).toBe('cancelled');
    expect(await verifyBalances(d.db)).toEqual([]);
  });
});

describe('cancel', () => {
  it('refunds in full to the wallet before a rider is assigned, once', async () => {
    const a = await customer(5000);
    const o = await order(a.token);
    await act(a.token, o.id, 'pay', { method: 'wallet' });
    expect((await act(a.token, o.id, 'cancel')).body.status).toBe('cancelled');
    expect((await act(a.token, o.id, 'cancel')).status).toBe(409);
    expect(await wallet(a.token)).toMatchObject({ availableKobo: naira(5000), heldKobo: 0 });
  });

  it('cannot be done here once a rider is assigned', async () => {
    const a = await customer(5000);
    const o = await order(a.token);
    await act(a.token, o.id, 'pay', { method: 'wallet' });
    await col(d.db).jobs.updateOne({ _id: o.id }, { $set: { status: 'assigned' } });
    expect((await act(a.token, o.id, 'cancel')).body.error).toBe('cannot_cancel_now');
    expect(await wallet(a.token)).toMatchObject({ heldKobo: naira(2800) });
  });
});

describe('pricing settings', () => {
  it('only a Super admin can change them, and the change is logged', async () => {
    const a = await customer();
    const next = { distanceBands: [{ upToKm: null, feeKobo: naira(1000) }], parcelMultiplierBps: { small: 10000, medium: 10000, large: 10000, xlarge: 10000 }, bookingFeeKobo: 0 };
    const put = (data: unknown) => call('PUT', '/admin/settings/courier-pricing', a.token, data);
    expect((await put(next)).status).toBe(403);
    await col(d.db).users.updateOne({ _id: a.id }, { $addToSet: { roles: 'admin_super' } });
    expect((await put({ nonsense: true })).status).toBe(400);
    expect((await put(next)).status).toBe(200);
    expect(await col(d.db).audit.countDocuments({ actorId: a.id, action: 'set_courier_pricing' })).toBe(1);
  });
});

describe('temporary distance estimate', () => {
  it('gives a plausible figure for Yaba to Lekki Phase 1', async () => {
    const km = await estimatedDistance(yaba, lekki);
    expect(km).toBeGreaterThan(10);
    expect(km).toBeLessThan(25);
  });
});
