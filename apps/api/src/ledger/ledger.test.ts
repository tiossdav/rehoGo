import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { naira, quoteShopping, reconcileShopping } from '@logistics/domain';
import { type Database, disconnect, withTransaction } from '../db.ts';
import { col } from '../schema.ts';
import { freshTestDb, makeUser, resetTestData } from '../testing.ts';
import { balanceOf, ensureAccount, partnerAccounts, platformAccounts, userWallet } from './accounts.ts';
import { fundShopper, holdForJob, refundToWallet, releaseCourier, settleShopping, topUp } from './flows.ts';
import { IdempotencyConflictError, InsufficientFundsError, LedgerError, post, verifyBalances } from './ledger.ts';

let d: Database;
beforeAll(async () => { d = await freshTestDb(); });
afterAll(async () => { await disconnect(d); });
beforeEach(async () => { await resetTestData(d); });

const run = <T>(fn: Parameters<typeof withTransaction<T>>[1]) => withTransaction(d, fn);
const bal = (id: string) => balanceOf(d.db, id);

async function sumOfAllAccounts(): Promise<number> {
  const rows = await col(d.db).accounts.find().toArray();
  return rows.reduce((s, a) => s + a.balanceKobo, 0);
}

describe('courier money flow (brief sample CR-20418, ₦2,800)', () => {
  it('top up, pay, hold, deliver, release', async () => {
    const customer = await makeUser(d, 'Ngozi Adeleke');
    const rider = await makeUser(d, 'Tunde Adeyemi');
    const jobId = crypto.randomUUID();

    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(5000), gatewayRef: 'ref-1' }));
    await run((tx) => holdForJob(tx, { userId: customer, jobId, amountKobo: naira(2800) }));

    const w = await userWallet(d.db, customer);
    expect(await bal(w.available)).toBe(naira(2200));
    expect(await bal(w.held)).toBe(naira(2800));

    // The rider earns ₦2,000 of the ₦2,800. Illustrative: earnings are a setting.
    await run((tx) => releaseCourier(tx, { customerId: customer, partnerId: rider, jobId, totalKobo: naira(2800), partnerEarningKobo: naira(2000) }));

    const p = await platformAccounts(d.db);
    const r = await partnerAccounts(d.db, rider);
    expect(await bal(w.held)).toBe(0);
    expect(await bal(r.payable)).toBe(naira(2000));
    expect(await bal(p.revenue)).toBe(naira(800));
    expect(await sumOfAllAccounts()).toBe(0);
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('cancellation returns held money to the wallet', async () => {
    const customer = await makeUser(d);
    const jobId = crypto.randomUUID();
    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(5000), gatewayRef: 'ref-2' }));
    await run((tx) => holdForJob(tx, { userId: customer, jobId, amountKobo: naira(2800) }));
    await run((tx) => refundToWallet(tx, { userId: customer, jobId, refundId: 'cancel', amountKobo: naira(2800) }));
    const w = await userWallet(d.db, customer);
    expect(await bal(w.available)).toBe(naira(5000));
    expect(await bal(w.held)).toBe(0);
  });
});

describe('shopping money flow (brief sample SP-20431)', () => {
  it('pays ₦30,250, shopper spends ₦22,700, ₦4,250 returns to the wallet', async () => {
    const customer = await makeUser(d, 'Ngozi Adeleke');
    const shopper = await makeUser(d, 'Blessing Eze');
    const jobId = crypto.randomUUID();
    const quote = quoteShopping({ estimateKobo: naira(24500), bufferBps: 1000, serviceFeeKobo: naira(1800), deliveryFeeKobo: naira(1500) });

    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(40000), gatewayRef: 'ref-3' }));
    await run((tx) => holdForJob(tx, { userId: customer, jobId, amountKobo: quote.totalKobo }));
    await run((tx) => fundShopper(tx, { customerId: customer, shopperId: shopper, jobId, amountKobo: quote.authorisedLimitKobo }));

    const rec = reconcileShopping({
      paidKobo: quote.totalKobo, itemsActualKobo: naira(22700), serviceFeeKobo: quote.serviceFeeKobo,
      deliveryFeeKobo: quote.deliveryFeeKobo, authorisedLimitKobo: quote.authorisedLimitKobo,
    });
    await run((tx) => settleShopping(tx, {
      customerId: customer, shopperId: shopper, jobId, floatFundedKobo: quote.authorisedLimitKobo,
      itemsActualKobo: rec.itemsActualKobo, feesKobo: quote.serviceFeeKobo + quote.deliveryFeeKobo,
      shopperEarningKobo: naira(1000),
    }));

    const w = await userWallet(d.db, customer);
    const s = await partnerAccounts(d.db, shopper);
    const p = await platformAccounts(d.db);
    expect(rec.refundKobo).toBe(naira(4250));
    expect(await bal(w.available)).toBe(naira(40000 - 30250 + 4250));
    expect(await bal(w.held)).toBe(0);
    expect(await bal(s.float)).toBe(0);
    expect(await bal(s.payable)).toBe(naira(1000));
    expect(await bal(p.merchant)).toBe(naira(22700));
    expect(await bal(p.revenue)).toBe(naira(2300));
    expect(await sumOfAllAccounts()).toBe(0);
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('cannot settle with more spent than the shopper was given', async () => {
    const customer = await makeUser(d);
    const shopper = await makeUser(d);
    await expect(run((tx) => settleShopping(tx, {
      customerId: customer, shopperId: shopper, jobId: crypto.randomUUID(), floatFundedKobo: naira(1000),
      itemsActualKobo: naira(1001), feesKobo: naira(100), shopperEarningKobo: 0,
    }))).rejects.toThrow('more than the money given');
  });
});

describe('ledger guarantees', () => {
  it('refuses to spend money the wallet does not have, and records nothing', async () => {
    const customer = await makeUser(d);
    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(1000), gatewayRef: 'ref-4' }));
    const before = await col(d.db).journals.countDocuments();
    await expect(run((tx) => holdForJob(tx, { userId: customer, jobId: crypto.randomUUID(), amountKobo: naira(1001) })))
      .rejects.toBeInstanceOf(InsufficientFundsError);
    expect(await col(d.db).journals.countDocuments()).toBe(before);
    const w = await userWallet(d.db, customer);
    expect(await bal(w.available)).toBe(naira(1000));
  });

  it('a failure half-way rolls back every balance change', async () => {
    const customer = await makeUser(d);
    const w = await userWallet(d.db, customer);
    const p = await platformAccounts(d.db);
    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(1000), gatewayRef: 'ref-5' }));
    // First entry would succeed, second fails: the wallet debit must be undone.
    await expect(run((tx) => post(tx, {
      idempotencyKey: 'half', kind: 't',
      entries: [
        { accountId: p.gateway, amountKobo: naira(1500) },
        { accountId: w.available, amountKobo: -naira(1500) },
      ],
    }))).rejects.toBeInstanceOf(InsufficientFundsError);
    expect(await bal(p.gateway)).toBe(-naira(1000));
    expect(await bal(w.available)).toBe(naira(1000));
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('a retried top-up credits once', async () => {
    const customer = await makeUser(d);
    const a = await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(1000), gatewayRef: 'dup' }));
    const b = await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(1000), gatewayRef: 'dup' }));
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(true);
    expect(b.journalId).toBe(a.journalId);
    const w = await userWallet(d.db, customer);
    expect(await bal(w.available)).toBe(naira(1000));
  });

  it('reusing a key for a different amount is an error, not a silent no-op', async () => {
    const customer = await makeUser(d);
    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(1000), gatewayRef: 'same' }));
    await expect(run((tx) => topUp(tx, { userId: customer, amountKobo: naira(2000), gatewayRef: 'same' })))
      .rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('rejects an unbalanced journal in code', async () => {
    const a = await ensureAccount(d.db, { code: 't:a', kind: 'gateway_clearing', allowNegative: true });
    const b = await ensureAccount(d.db, { code: 't:b', kind: 'gateway_clearing', allowNegative: true });
    await expect(run((tx) => post(tx, { idempotencyKey: 'x', kind: 't', entries: [{ accountId: a, amountKobo: 100 }, { accountId: b, amountKobo: -50 }] })))
      .rejects.toBeInstanceOf(LedgerError);
  });

  it('the database itself rejects an unbalanced journal, even if code is bypassed', async () => {
    await expect(col(d.db).journals.insertOne({
      _id: 'raw', idempotencyKey: 'raw', kind: 't', jobId: null, reference: null, payloadHash: 'h', createdAt: new Date(),
      entries: [{ accountId: 'a', amountKobo: 100 }, { accountId: 'b', amountKobo: -40 }],
    })).rejects.toThrow(/validation/i);
  });

  it('the database itself rejects a negative wallet, even if code is bypassed', async () => {
    const customer = await makeUser(d);
    const w = await userWallet(d.db, customer);
    await expect(col(d.db).accounts.updateOne({ _id: w.available }, { $inc: { balanceKobo: -1 } })).rejects.toThrow(/validation/i);
  });

  it('parallel payments never overspend a wallet', async () => {
    const customer = await makeUser(d);
    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(5000), gatewayRef: 'race' }));
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        run((tx) => holdForJob(tx, { userId: customer, jobId: crypto.randomUUID(), amountKobo: naira(1000) })),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    const w = await userWallet(d.db, customer);
    expect(await bal(w.available)).toBe(0);
    expect(await bal(w.held)).toBe(naira(5000));
    expect(await verifyBalances(d.db)).toEqual([]);
  });

  it('parallel retries of one payment record it once', async () => {
    const customer = await makeUser(d);
    await run((tx) => topUp(tx, { userId: customer, amountKobo: naira(5000), gatewayRef: 'base' }));
    const jobId = crypto.randomUUID();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => run((tx) => holdForJob(tx, { userId: customer, jobId, amountKobo: naira(1000) }))),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    const w = await userWallet(d.db, customer);
    expect(await bal(w.held)).toBe(naira(1000));
    expect(await verifyBalances(d.db)).toEqual([]);
  });
});
