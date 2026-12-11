import { applyBps, assertTransition } from '@logistics/domain';
import { MongoServerError } from 'mongodb';
import type { Database } from '../db.ts';
import { col } from '../schema.ts';
import { getShoppingSettings } from '../shopping/settings.ts';
import { expireApprovals } from '../shopping/shopper.ts';
import { getRiderShareBps } from './settings.ts';

/** Proposed values (PRD P17), not yet approved. */
export const DISPATCH_RULES = { offerLifetimeMs: 30_000, searchLimitMs: 10 * 60_000, locationFreshMs: 2 * 60_000, maxKm: 15 };

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = (v: number) => (v * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

/**
 * One pass of matching: expire old offers, give up on searches that ran too long, and offer each
 * waiting job to the nearest free rider or shopper. Safe to run repeatedly. The database allows only one live
 * offer per job and per rider.
 */
export async function dispatch(d: Database, now = new Date()): Promise<void> {
  const c = col(d.db);
  await c.offers.updateMany({ status: 'offered', expiresAt: { $lte: now } }, { $set: { status: 'expired' } });
  await expireApprovals(d, now);

  const share = await getRiderShareBps(d);
  for await (const job of c.jobs.find({ status: 'matching' }).sort({ paidAt: 1 })) {
    await match(d, now, {
      kind: 'courier', job, role: 'rider', from: job.pickup,
      earningKobo: share === null ? null : applyBps(job.price.deliveryFeeKobo, share),
    });
  }
  const settings = await getShoppingSettings(d);
  for await (const job of c.shopping.find({ status: 'matching' }).sort({ paidAt: 1 })) {
    await match(d, now, {
      kind: 'shopping', job, role: 'shopper', from: job.store,
      earningKobo: settings && applyBps(job.price.serviceFeeKobo + job.price.deliveryFeeKobo, settings.shopperShareBps),
    });
  }
}

async function match(
  d: Database,
  now: Date,
  a: {
    kind: 'courier' | 'shopping';
    job: { _id: string; customerId: string; createdAt: Date; history: { status: string; at: Date }[] };
    role: 'rider' | 'shopper';
    from: { lat: number; lng: number };
    earningKobo: number | null;
  },
): Promise<void> {
  const c = col(d.db);
  const { job } = a;
  if (await c.offers.findOne({ jobId: job._id, status: 'offered' })) return;
  const started = job.history.findLast((h) => h.status === 'matching')?.at ?? job.createdAt;
  if (now.getTime() - started.getTime() > DISPATCH_RULES.searchLimitMs) {
    assertTransition(a.kind, 'matching', 'no_partner');
    const update = { $set: { status: 'no_partner' as const }, $push: { history: { status: 'no_partner' as const, at: now, actor: 'system' } } };
    const filter = { _id: job._id, status: 'matching' as const };
    if (a.kind === 'courier') await c.jobs.updateOne(filter, update);
    else await c.shopping.updateOne(filter, update);
    return;
  }
  if (a.earningKobo === null) return; // Cannot offer a job without knowing what it pays.

  const tried = (await c.offers.find({ jobId: job._id }).toArray()).map((o) => o.partnerId);
  const busy = (await c.offers.find({ status: 'offered' }).toArray()).map((o) => o.partnerId);
  const free = await c.partners
    .find({
      _id: { $nin: [...tried, ...busy, job.customerId] }, role: a.role, status: 'approved', online: true, activeJobId: null,
      locationAt: { $gt: new Date(now.getTime() - DISPATCH_RULES.locationFreshMs) },
    })
    .toArray();
  const nearest = free
    .map((p) => ({ p, away: km(p.location!, a.from) }))
    .filter((x) => x.away <= DISPATCH_RULES.maxKm)
    .sort((x, y) => x.away - y.away)[0];
  if (!nearest) return;
  try {
    await c.offers.insertOne({
      _id: crypto.randomUUID(), kind: a.kind, jobId: job._id, partnerId: nearest.p._id, status: 'offered',
      earningKobo: a.earningKobo, expiresAt: new Date(now.getTime() + DISPATCH_RULES.offerLifetimeMs),
    });
  } catch (err) {
    if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
  }
}
