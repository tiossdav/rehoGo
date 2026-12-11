import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { type Database, disconnect } from '../db.ts';
import { createOpayClient } from '../payments/opay.ts';
import { col } from '../schema.ts';
import { freshTestDb, resetTestData } from '../testing.ts';
import { normalisePhone } from './phone.ts';

let d: Database;
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let base: string;
let time = new Date('2026-12-08T10:00:00Z');
const advance = (seconds: number) => { time = new Date(time.getTime() + seconds * 1000); };
const inbox: { phone: string; message: string }[] = [];
const lastCode = () => /\d{6}/.exec(inbox.at(-1)!.message)![0];

const fakeOpay = createOpayClient(
  { merchantId: 'm', publicKey: 'p', secretKey: 's', baseUrl: 'https://testapi.example', returnUrl: 'https://r', callbackUrl: 'https://c' },
  async () => Response.json({ code: '00000', data: { orderNo: 'o', cashierUrl: 'https://pay.test/x', status: 'PENDING', amount: { total: 1, currency: 'NGN' } } }),
);

beforeAll(async () => {
  d = await freshTestDb();
  // Each test gets a new app, so the per-address limit does not carry over.
});
afterAll(async () => { await disconnect(d); });
beforeEach(async () => {
  await resetTestData(d);
  inbox.length = 0;
  server?.close();
  server = createApp(d, {
    authSecret: 'x'.repeat(32),
    sendSms: async (phone, message) => { inbox.push({ phone, message }); },
    opay: fakeOpay,
    now: () => time,
  }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

async function call(method: string, path: string, data?: unknown, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as any) };
}

async function signIn(phone = '08031234567') {
  await call('POST', '/auth/code', { phone });
  return (await call('POST', '/auth/verify', { phone, code: lastCode() })).body;
}

describe('phone numbers', () => {
  it('normalises Nigerian formats and rejects others', () => {
    for (const n of ['08031234567', '+234 803 123 4567', '234-803-123-4567']) expect(normalisePhone(n)).toBe('+2348031234567');
    for (const n of ['12345', '+14155550100', '0603123456', 5]) expect(normalisePhone(n)).toBeNull();
  });
});

describe('sign in', () => {
  it('creates a customer account on first sign-in and reuses it later', async () => {
    const first = await signIn();
    expect(first.isNew).toBe(true);
    expect(first.user).toMatchObject({ phone: '+2348031234567', roles: ['customer'] });
    advance(61);
    const second = await signIn('+2348031234567');
    expect(second.isNew).toBe(false);
    expect(second.user.id).toBe(first.user.id);
  });

  it('never stores the code or the session token as written', async () => {
    const { token } = await signIn();
    const stored = JSON.stringify([await col(d.db).otps.find().toArray(), await col(d.db).sessions.find().toArray()]);
    expect(stored).not.toContain(lastCode());
    expect(stored).not.toContain(token);
  });

  it('a code works once', async () => {
    await signIn();
    expect((await call('POST', '/auth/verify', { phone: '08031234567', code: lastCode() })).status).toBe(401);
  });

  it('a code expires', async () => {
    await call('POST', '/auth/code', { phone: '08031234567' });
    advance(601);
    expect((await call('POST', '/auth/verify', { phone: '08031234567', code: lastCode() })).status).toBe(401);
  });

  it('locks the code after five wrong tries, even when they arrive together', async () => {
    await call('POST', '/auth/code', { phone: '08031234567' });
    const wrong = lastCode() === '000000' ? '111111' : '000000';
    await Promise.all(Array.from({ length: 12 }, () => call('POST', '/auth/verify', { phone: '08031234567', code: wrong })));
    expect((await col(d.db).otps.findOne({}))!.tries).toBe(5);
    expect((await call('POST', '/auth/verify', { phone: '08031234567', code: lastCode() })).status).toBe(401);
  });

  it('limits how often codes are sent', async () => {
    const send = () => call('POST', '/auth/code', { phone: '08031234567' });
    expect((await send()).status).toBe(202);
    expect((await send()).body.error).toBe('wait_before_resending');
    for (let i = 0; i < 4; i++) { advance(61); expect((await send()).status).toBe(202); }
    advance(61);
    expect((await send()).body.error).toBe('too_many_codes');
    expect(inbox).toHaveLength(5);
  });

  it('sign-out, blocking and expiry all end access', async () => {
    const a = await signIn();
    expect((await call('GET', '/me', undefined, a.token)).status).toBe(200);
    await call('POST', '/auth/logout', {}, a.token);
    expect((await call('GET', '/me', undefined, a.token)).status).toBe(401);

    advance(61);
    const b = await signIn();
    await col(d.db).users.updateOne({ _id: b.user.id }, { $set: { blocked: true } });
    expect((await call('GET', '/me', undefined, b.token)).status).toBe(401);

    await col(d.db).users.updateOne({ _id: b.user.id }, { $set: { blocked: false } });
    advance(31 * 24 * 3600);
    expect((await call('GET', '/me', undefined, b.token)).status).toBe(401);
  });

  it('answers badly formed requests with 400', async () => {
    expect((await call('POST', '/auth/code', { phone: 'abc' })).status).toBe(400);
    const res = await fetch(`${base}/auth/code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
    expect(res.status).toBe(400);
  });
});

describe('wallet', () => {
  it('needs sign-in', async () => {
    for (const path of ['/wallet', '/wallet/transactions', '/payments/x']) expect((await call('GET', path)).status).toBe(401);
  });

  it('starts empty, and a top-up credits nothing until OPay confirms', async () => {
    const { token } = await signIn();
    const top = await call('POST', '/wallet/top-ups', { amountKobo: 500000, method: 'checkout' }, token);
    expect(top.status).toBe(201);
    expect(top.body).toMatchObject({ status: 'pending', cashierUrl: 'https://pay.test/x' });
    expect((await call('GET', '/wallet', undefined, token)).body).toEqual({ availableKobo: 0, heldKobo: 0, promoKobo: 0 });
  });

  it('rejects bad amounts', async () => {
    const { token } = await signIn();
    for (const amountKobo of [-100, 0, 150, 10_000.5, '5000', 999_999_999_00]) {
      expect((await call('POST', '/wallet/top-ups', { amountKobo, method: 'checkout' }, token)).status).toBe(400);
    }
  });

  it("hides one customer's payment from another", async () => {
    const a = await signIn('08031234567');
    const b = await signIn('08039999999');
    const top = await call('POST', '/wallet/top-ups', { amountKobo: 500000, method: 'checkout' }, a.token);
    expect((await call('GET', `/payments/${top.body.reference}`, undefined, a.token)).status).toBe(200);
    expect((await call('GET', `/payments/${top.body.reference}`, undefined, b.token)).status).toBe(404);
  });
});
