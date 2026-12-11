import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { naira } from '@logistics/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { type Database, disconnect, withTransaction } from '../db.ts';
import { topUp } from '../ledger/flows.ts';
import { verifyBalances } from '../ledger/ledger.ts';
import { dispatch } from '../partner/dispatch.ts';
import { col } from '../schema.ts';
import { freshTestDb, resetTestData } from '../testing.ts';
import { setShoppingSettings } from './settings.ts';

let d: Database;
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let base: string;
let dir: string;
let time = new Date();
const sms: { phone: string; message: string }[] = [];
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);

beforeAll(async () => {
  d = await freshTestDb();
  dir = await mkdtemp(join(tmpdir(), 'uploads-'));
});
afterAll(async () => { server.close(); await disconnect(d); await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  server?.close();
  server = createApp(d, {
    authSecret: 'x'.repeat(32), fileDir: dir, now: () => time,
    sendSms: async (phone, message) => { sms.push({ phone, message }); },
  }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await resetTestData(d);
  time = new Date();
  // The design brief's illustrative sample.
  await setShoppingSettings(d, {
    bufferBps: 1000, serviceFeeKobo: naira(1800), deliveryFeeKobo: naira(1500), shopperShareBps: 7000, priceList: [],
  }, { id: null, role: 'test' });
});

async function call(method: string, path: string, token?: string, data?: unknown) {
  const image = Buffer.isBuffer(data);
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': image ? 'image/jpeg' : 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: data === undefined ? undefined : image ? new Uint8Array(data) : JSON.stringify(data),
  });
  const json = res.headers.get('content-type')?.includes('json');
  return { status: res.status, body: json ? ((await res.json()) as any) : null };
}

let phone = 8060000000;
async function person(...roles: string[]) {
  const number = `0${++phone}`;
  await call('POST', '/auth/code', undefined, { phone: number });
  const code = /\d{6}/.exec(sms.at(-1)!.message)![0];
  const { body } = await call('POST', '/auth/verify', undefined, { phone: number, code });
  if (roles.length) await col(d.db).users.updateOne({ _id: body.user.id }, { $addToSet: { roles: { $each: roles as any } } });
  return { token: body.token as string, id: body.user.id as string };
}
const upload = async (token: string) => (await call('POST', '/files', token, PHOTO)).body.fileId as string;
const wallet = async (token: string) => (await call('GET', '/wallet', token)).body;
const place = { lat: 6.5, lng: 3.36, address: 'Tejuosho Market' };

/** A paid ₦24,500 order, accepted by a shopper, waiting for float. */
async function assigned(substitution = 'ask') {
  const s = await person();
  await call('PUT', '/partner/application', s.token, {
    role: 'shopper', fullName: 'Blessing Eze', guarantor: { name: 'Ade Bello', phone: '08099999999' },
    bank: { bankCode: '999', accountNumber: '0123456789' }, idDocumentFileId: await upload(s.token),
  });
  const ops = await person('admin_operations');
  const finance = await person('admin_finance');
  await call('POST', `/admin/partners/${s.id}/review`, ops.token, { decision: 'approve' });
  await call('POST', '/partner/online', s.token, { online: true, lat: 6.501, lng: 3.361 });

  const c = await person();
  await withTransaction(d, (tx) => topUp(tx, { userId: c.id, amountKobo: naira(40000), gatewayRef: c.id }));
  const item = (name: string, budget: number) => ({ name, quantity: 1, unit: 'pack', substitution, budgetKobo: naira(budget) });
  const order = (await call('POST', '/shopping/orders', c.token, {
    store: place, dropoff: { lat: 6.49, lng: 3.35, address: 'Surulere' }, items: [item('Rice', 20000), item('Oil', 4500)],
  })).body;
  await call('POST', `/shopping/orders/${order.id}/pay`, c.token, { method: 'wallet' });
  await dispatch(d, time);
  const offer = (await call('GET', '/partner/offer', s.token)).body.offer;
  await call('POST', `/partner/offers/${offer.id}/accept`, s.token, {});

  const [rice, oil] = order.items.map((i: { id: string }) => i.id) as [string, string];
  const photo = await upload(s.token);
  return {
    c, s, ops, finance, order, rice, oil, photo,
    send: (n: number) => call('POST', `/admin/shopping/${order.id}/float-sent`, finance.token, { amountKobo: naira(n), reference: 'TRF-1' }),
    buy: (itemId: string, n: number, extra = {}) =>
      call('POST', `/partner/shopping/items/${itemId}/buy`, s.token, { priceKobo: naira(n), photoFileId: photo, ...extra }),
    ask: (itemId: string, n: number, substituteName?: string) =>
      call('POST', `/partner/shopping/items/${itemId}/ask`, s.token, { priceKobo: naira(n), substituteName }),
    answer: (approve: boolean) => call('POST', `/shopping/orders/${order.id}/approval`, c.token, { approve }),
    view: async () => (await call('GET', `/shopping/orders/${order.id}`, c.token)).body,
    async finishAndDeliver() {
      await call('POST', '/partner/shopping/finish', s.token, { receiptFileIds: [photo] });
      await call('POST', '/partner/shopping/arrived-dropoff', s.token, {});
      const code = (await call('GET', `/shopping/orders/${order.id}`, c.token)).body.deliveryCode;
      return call('POST', '/partner/shopping/deliver', s.token, { code, photoFileId: photo });
    },
  };
}

describe('shopping', () => {
  it('matches the sample: pays ₦30,250, spends ₦22,700, gets ₦4,250 back', async () => {
    const x = await assigned();
    expect(x.order.price.totalKobo).toBe(naira(30250));
    expect((await x.buy(x.rice, 1000)).status).toBe(409); // no float yet
    expect((await x.send(26950)).status).toBe(204);
    expect((await x.send(26950)).status).toBe(409); // not twice
    await x.buy(x.rice, 18500);
    await x.buy(x.oil, 4200);
    expect((await x.finishAndDeliver()).body.status).toBe('reconciled');

    expect((await x.view()).summary).toMatchObject({ finalKobo: naira(26000), returnedKobo: naira(4250) });
    expect(await wallet(x.c.token)).toMatchObject({ availableKobo: naira(14000), heldKobo: 0 });
    expect((await call('GET', '/partner/earnings', x.s.token)).body.unpaidKobo).toBe(naira(2310));
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('cannot pass the limit until the customer pays the difference and the float is sent', async () => {
    const x = await assigned();
    await x.send(26950);
    await x.buy(x.rice, 20000);
    expect((await x.buy(x.oil, 8000)).body.error).toBe('needs_approval');
    await x.ask(x.oil, 8000);
    await x.answer(true);
    expect(await wallet(x.c.token)).toMatchObject({ heldKobo: naira(4350) }); // fees 3,300 + extra 1,050
    expect((await x.buy(x.oil, 8000)).body.error).toBe('waiting_for_float');
    await x.send(1050);
    expect((await x.buy(x.oil, 8000)).status).toBe(200);
    await x.finishAndDeliver();
    expect(await wallet(x.c.token)).toMatchObject({ availableKobo: naira(8700), heldKobo: 0 });
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('follows the substitution rule', async () => {
    const strict = await assigned('none');
    await strict.send(26950);
    expect((await strict.buy(strict.oil, 4000, { substituteName: 'Other oil' })).body.error).toBe('substitution_not_allowed');

    const x = await assigned('ask');
    await x.send(26950);
    expect((await x.buy(x.oil, 4000, { substituteName: 'Other oil' })).body.error).toBe('needs_approval');
    await x.ask(x.oil, 4000, 'Other oil');
    await x.answer(true);
    expect((await x.buy(x.oil, 4000, { substituteName: 'Other oil' })).status).toBe(200);
  });

  it('drops the item when the customer does not answer in time', async () => {
    const x = await assigned();
    await x.send(26950);
    await x.ask(x.oil, 9000);
    time = new Date(time.getTime() + 301_000);
    expect((await x.answer(true)).status).toBe(409);
    await dispatch(d, time);
    const view = await x.view();
    expect(view.status).toBe('shopping');
    expect(view.items[1].status).toBe('unavailable');
  });

  it('returns unsent extra money at delivery', async () => {
    const x = await assigned();
    await x.send(26950);
    await x.buy(x.rice, 20000);
    await x.ask(x.oil, 8000);
    await x.answer(true);
    await call('POST', `/partner/shopping/items/${x.oil}/unavailable`, x.s.token, {});
    await x.finishAndDeliver();
    expect(await wallet(x.c.token)).toMatchObject({ availableKobo: naira(16700), heldKobo: 0 });
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('refunds everything when operations cancels, only after the float is returned', async () => {
    const x = await assigned();
    await x.send(26950);
    const cancel = (floatReturned: boolean) =>
      call('POST', `/admin/shopping/${x.order.id}/cancel`, x.ops.token, { reason: 'Market closed', floatReturned });
    expect((await cancel(false)).status).toBe(409);
    expect((await cancel(true)).status).toBe(204);
    expect(await wallet(x.c.token)).toMatchObject({ availableKobo: naira(40000), heldKobo: 0 });
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('never shows the shopper the code or a phone number', async () => {
    const x = await assigned();
    await x.send(26950);
    await x.buy(x.rice, 1000);
    await x.buy(x.oil, 1000);
    await call('POST', '/partner/shopping/finish', x.s.token, { receiptFileIds: [] });
    const seen = JSON.stringify((await call('GET', '/partner/shopping', x.s.token)).body);
    expect(seen).not.toContain((await x.view()).deliveryCode);
    expect(seen).not.toContain('+234');
  });
});
