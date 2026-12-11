import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { naira } from '@logistics/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { setPricing } from '../courier/service.ts';
import { type Database, disconnect, withTransaction } from '../db.ts';
import { balanceOf, platformAccounts } from '../ledger/accounts.ts';
import { topUp } from '../ledger/flows.ts';
import { verifyBalances } from '../ledger/ledger.ts';
import { col } from '../schema.ts';
import { freshTestDb, resetTestData } from '../testing.ts';
import { dispatch } from './dispatch.ts';
import { setRiderShareBps } from './settings.ts';

let d: Database;
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let base: string;
let dir: string;
let time = new Date();
const later = (seconds: number) => { time = new Date(time.getTime() + seconds * 1000); };
const sms: { phone: string; message: string }[] = [];
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6, 7]);

beforeAll(async () => {
  d = await freshTestDb();
  dir = await mkdtemp(join(tmpdir(), 'uploads-'));
});
afterAll(async () => { server.close(); await disconnect(d); await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  // A new server each time, so the per-address sign-in limit does not carry between tests.
  server?.close();
  server = createApp(d, {
    authSecret: 'x'.repeat(32), fileDir: dir, distance: async () => 14.2, now: () => time,
    sendSms: async (phone, message) => { sms.push({ phone, message }); },
  }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await resetTestData(d);
  sms.length = 0;
  time = new Date();
  await setPricing(d, {
    distanceBands: [{ upToKm: null, feeKobo: naira(2600) }],
    parcelMultiplierBps: { small: 10000, medium: 10000, large: 10000, xlarge: 10000 },
    bookingFeeKobo: naira(200),
  }, { id: null, role: 'test' });
  await setRiderShareBps(d, 7000, { id: null, role: 'test' });
});

async function call(method: string, path: string, token?: string, data?: unknown) {
  const image = Buffer.isBuffer(data);
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': image ? 'image/jpeg' : 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: data === undefined ? undefined : image ? new Uint8Array(data) : JSON.stringify(data),
  });
  const json = res.headers.get('content-type')?.includes('json');
  return { status: res.status, body: json ? ((await res.json()) as any) : Buffer.from(await res.arrayBuffer()) as any };
}

let phone = 8050000000;
async function person(...roles: string[]) {
  const number = `0${++phone}`;
  await call('POST', '/auth/code', undefined, { phone: number });
  const code = /\d{6}/.exec(sms.at(-1)!.message)![0];
  const { body } = await call('POST', '/auth/verify', undefined, { phone: number, code });
  if (roles.length) await col(d.db).users.updateOne({ _id: body.user.id }, { $addToSet: { roles: { $each: roles as any } } });
  return { token: body.token as string, id: body.user.id as string };
}
const upload = async (token: string) => (await call('POST', '/files', token, PHOTO)).body.fileId as string;

async function application(token: string) {
  return {
    fullName: 'Tunde Adeyemi', guarantor: { name: 'Ade Bello', phone: '08099999999' },
    vehicle: { type: 'motorbike', plate: 'lsd-123ab' }, bank: { bankCode: '999', accountNumber: '0123456789' },
    idDocumentFileId: await upload(token), vehiclePapersFileId: await upload(token),
  };
}

async function rider(lat = 6.51, lng = 3.37) {
  const r = await person();
  await call('PUT', '/partner/application', r.token, await application(r.token));
  const admin = await person('admin_operations');
  await call('POST', `/admin/partners/${r.id}/review`, admin.token, { decision: 'approve' });
  await call('POST', '/partner/online', r.token, { online: true, lat, lng });
  return r;
}

async function paidOrder() {
  const c = await person();
  await withTransaction(d, (tx) => topUp(tx, { userId: c.id, amountKobo: naira(5000), gatewayRef: c.id }));
  const q = await call('POST', '/courier/quotes', c.token, {
    size: 'medium', pickup: { lat: 6.5095, lng: 3.3711, address: 'Yaba' }, dropoff: { lat: 6.4478, lng: 3.4723, address: 'Lekki' },
  });
  const o = await call('POST', '/courier/orders', c.token, {
    quoteId: q.body.quoteId, receiver: { name: 'Chidinma', phone: '08055555555' }, description: 'Documents', noProhibitedItems: true,
  });
  await call('POST', `/courier/orders/${o.body.id}/pay`, c.token, { method: 'wallet' });
  return { customer: c, id: o.body.id as string };
}

const offerOf = async (token: string) => (await call('GET', '/partner/offer', token)).body.offer;
const view = async (o: { customer: { token: string }; id: string }) => (await call('GET', `/courier/orders/${o.id}`, o.customer.token)).body;
const step = (token: string, name: string, data: unknown = {}) => call('POST', `/partner/job/${name}`, token, data);

async function assigned() {
  const r = await rider();
  const o = await paidOrder();
  await dispatch(d, time);
  await call('POST', `/partner/offers/${(await offerOf(r.token)).id}/accept`, r.token, {});
  return { r, o };
}
async function atDropoff() {
  const x = await assigned();
  await step(x.r.token, 'arrived-pickup');
  await step(x.r.token, 'picked-up', { photoFileId: await upload(x.r.token) });
  await step(x.r.token, 'arrived-dropoff');
  return { ...x, code: (await view(x.o)).deliveryCode as string, photoFileId: await upload(x.r.token) };
}

describe('joining', () => {
  it('cannot go online before approval', async () => {
    const r = await person();
    await call('PUT', '/partner/application', r.token, await application(r.token));
    expect((await call('POST', '/partner/online', r.token, { online: true, lat: 6.5, lng: 3.37 })).status).toBe(403);
  });

  it('documents are encrypted on disk, and each admin view is logged', async () => {
    const r = await person();
    const app = await application(r.token);
    await call('PUT', '/partner/application', r.token, app);
    const onDisk = await readFile(join(dir, app.idDocumentFileId));
    expect(onDisk.includes(PHOTO)).toBe(false);
    expect((await call('GET', `/admin/files/${app.idDocumentFileId}`, r.token)).status).toBe(403);
    const admin = await person('admin_operations');
    expect((await call('GET', `/admin/files/${app.idDocumentFileId}`, admin.token)).body).toEqual(PHOTO);
    expect(await col(d.db).audit.countDocuments({ action: 'view_document', actorId: admin.id })).toBe(1);
  });

  it("rejects files that are not images, and other people's uploads", async () => {
    const a = await person();
    const b = await person();
    expect((await call('POST', '/files', a.token, Buffer.from('<script>'))).status).toBe(415);
    const stolen = await application(a.token);
    expect((await call('PUT', '/partner/application', b.token, stolen)).body.error).toBe('unknown_file');
  });
});

describe('offers', () => {
  it('goes to the nearest rider, then the next one if declined', async () => {
    const far = await rider(6.56, 3.37);
    const near = await rider(6.51, 3.371);
    await paidOrder();
    await dispatch(d, time);
    expect(await offerOf(far.token)).toBeNull();
    const offer = await offerOf(near.token);
    expect(offer.earningKobo).toBe(naira(1820)); // 70% of ₦2,600
    await call('POST', `/partner/offers/${offer.id}/decline`, near.token, {});
    await dispatch(d, time);
    expect(await offerOf(far.token)).not.toBeNull();
  });

  it('expires after 30 seconds', async () => {
    const r = await rider();
    await paidOrder();
    await dispatch(d, time);
    const offer = await offerOf(r.token);
    later(31);
    expect((await call('POST', `/partner/offers/${offer.id}/accept`, r.token, {})).status).toBe(409);
  });

  it('gives up after ten minutes, and the customer can search again', async () => {
    const o = await paidOrder();
    later(601);
    await dispatch(d, time);
    expect((await view(o)).status).toBe('no_partner');
    expect((await call('POST', `/courier/orders/${o.id}/search-again`, o.customer.token, {})).body.status).toBe('matching');
  });

  it('a cancelled order cannot be accepted', async () => {
    const r = await rider();
    const o = await paidOrder();
    await dispatch(d, time);
    const offer = await offerOf(r.token);
    await call('POST', `/courier/orders/${o.id}/cancel`, o.customer.token, {});
    expect((await call('POST', `/partner/offers/${offer.id}/accept`, r.token, {})).status).toBe(409);
    expect((await col(d.db).partners.findOne({ _id: r.id }))!.activeJobId).toBeNull();
  });
});

describe('delivery', () => {
  it('runs from offer to paid rider', async () => {
    const { r, o, code, photoFileId } = await atDropoff();
    const done = await step(r.token, 'deliver', { code, photoFileId });
    expect(done.body.status).toBe('settled');

    expect((await view(o)).status).toBe('settled');
    expect((await call('GET', '/wallet', o.customer.token)).body).toMatchObject({ availableKobo: naira(2200), heldKobo: 0 });
    expect((await call('GET', '/partner/earnings', r.token)).body.unpaidKobo).toBe(naira(1820));
    expect(await balanceOf(d.db, (await platformAccounts(d.db)).revenue)).toBe(naira(980));
    expect(await verifyBalances(d.db)).toEqual([]);
    expect((await call('GET', `/courier/orders/${o.id}/proof/${photoFileId}`, o.customer.token)).body).toEqual(PHOTO);
  });

  it('never shows the rider the code or any phone number; the receiver gets the code', async () => {
    const { r, code } = await atDropoff();
    const seen = JSON.stringify((await call('GET', '/partner/job', r.token)).body);
    expect(seen).not.toContain(code);
    expect(seen).not.toContain('+234');
    expect(sms.find((m) => m.phone === '+2348055555555')!.message).toContain(code);
  });

  it('keeps the money held on a wrong code and locks after five', async () => {
    const { r, o, code, photoFileId } = await atDropoff();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await step(r.token, 'deliver', { code: wrong, photoFileId })).body.error).toBe('wrong_code');
    expect((await step(r.token, 'deliver', { code, photoFileId })).status).toBe(423);
    expect((await call('GET', '/wallet', o.customer.token)).body.heldKobo).toBe(naira(2800));
  });

  it('pays once when delivery is submitted many times together', async () => {
    const { r, code, photoFileId } = await atDropoff();
    const results = await Promise.all(Array.from({ length: 4 }, () => step(r.token, 'deliver', { code, photoFileId })));
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
    expect((await call('GET', '/partner/earnings', r.token)).body.unpaidKobo).toBe(naira(1820));
  });

  it('cannot skip steps', async () => {
    const { r } = await assigned();
    expect((await step(r.token, 'arrived-dropoff')).status).toBe(409);
    expect((await step(r.token, 'deliver', { code: '123456', photoFileId: await upload(r.token) })).status).toBe(409);
  });

  it('a released job goes back to the search without that rider', async () => {
    const { r, o } = await assigned();
    await step(r.token, 'release', { reason: 'Bike fault' });
    await dispatch(d, time);
    expect((await view(o)).status).toBe('matching');
    expect(await offerOf(r.token)).toBeNull();
  });
});
