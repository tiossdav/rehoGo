import { randomInt } from 'node:crypto';
import { assertTransition, type JobState } from '@logistics/domain';
import type { SendSms } from '../auth/sms.ts';
import { type Database, withTransaction } from '../db.ts';
import { HttpError } from '../http.ts';
import { releaseCourier } from '../ledger/flows.ts';
import { col, type JobDoc } from '../schema.ts';

export const CODE_TRIES = 5;
const ACTIVE: JobState[] = ['assigned', 'at_pickup', 'picked_up', 'at_dropoff'];

export async function accept(d: Database, partnerId: string, offerId: string, now: Date) {
  const accepted = await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const session = tx.session;
    const offer = await c.offers.findOneAndUpdate(
      { _id: offerId, partnerId, status: 'offered', expiresAt: { $gt: now } },
      { $set: { status: 'accepted' } },
      { session },
    );
    if (!offer) throw new HttpError(409, 'offer_no_longer_available');
    assertTransition(offer.kind, 'matching', 'assigned');
    const filter = { _id: offer.jobId, status: 'matching' as const };
    const update = {
      $set: {
        status: 'assigned' as const, partnerId, partnerEarningKobo: offer.earningKobo,
        deliveryCode: String(randomInt(0, 1_000_000)).padStart(6, '0'), codeTries: 0,
      },
      $push: { history: { status: 'assigned' as const, at: now, actor: partnerId } },
    };
    const job = offer.kind === 'courier'
      ? await c.jobs.updateOne(filter, update, { session })
      : await c.shopping.updateOne(filter, update, { session });
    const rider = await c.partners.updateOne(
      { _id: partnerId, activeJobId: null, status: 'approved' },
      { $set: { activeJobId: offer.jobId } },
      { session },
    );
    if (!job.matchedCount || !rider.matchedCount) throw new HttpError(409, 'offer_no_longer_available');
    return offer;
  });
  return { kind: accepted.kind, jobId: accepted.jobId };
}

export async function activeJob(d: Database, partnerId: string): Promise<JobDoc> {
  const job = await col(d.db).jobs.findOne({ partnerId, status: { $in: ACTIVE } });
  if (!job) throw new HttpError(404, 'no_active_job');
  return job;
}

/** Moves the rider's own job one step, only from the expected state. */
async function step(d: Database, partnerId: string, from: JobState, to: JobState, extra: Partial<JobDoc> = {}) {
  assertTransition('courier', from, to);
  const job = await col(d.db).jobs.findOneAndUpdate(
    { partnerId, status: from },
    { $set: { ...extra, status: to }, $push: { history: { status: to, at: new Date(), actor: partnerId } } },
    { returnDocument: 'after' },
  );
  if (!job) throw new HttpError(409, 'wrong_step');
  return job;
}

export const arriveAtPickup = (d: Database, partnerId: string) => step(d, partnerId, 'assigned', 'at_pickup');
export const arriveAtDropoff = (d: Database, partnerId: string) => step(d, partnerId, 'picked_up', 'at_dropoff');

export async function pickUp(d: Database, sendSms: SendSms, partnerId: string, pickupPhotoId: string) {
  const job = await step(d, partnerId, 'at_pickup', 'picked_up', { pickupPhotoId });
  // The customer can still see the code in the app if this message fails.
  await sendSms(job.receiver.phone, `A parcel is on its way to you. Give the rider code ${job.deliveryCode} only when you receive it.`)
    .catch((err) => console.error('Delivery code SMS failed', err));
  return job;
}

/** Delivery is confirmed only by the receiver's code. Then, and only then, the held money is released. */
export async function deliver(d: Database, partnerId: string, a: { code: string; photoId: string }): Promise<JobDoc> {
  const jobs = col(d.db).jobs;
  // Count the try first, outside the transaction, so a wrong guess is never rolled back.
  const job = await jobs.findOneAndUpdate(
    { partnerId, status: 'at_dropoff', codeTries: { $lt: CODE_TRIES } },
    { $inc: { codeTries: 1 } },
  );
  if (!job) {
    const locked = await jobs.findOne({ partnerId, status: 'at_dropoff' });
    throw locked ? new HttpError(423, 'code_locked_contact_support') : new HttpError(409, 'wrong_step');
  }
  if (job.deliveryCode !== a.code) throw new HttpError(400, 'wrong_code');

  await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const session = tx.session;
    assertTransition('courier', 'at_dropoff', 'delivered');
    assertTransition('courier', 'delivered', 'settled');
    const now = new Date();
    const done = await c.jobs.updateOne(
      { _id: job._id, partnerId, status: 'at_dropoff' },
      {
        $set: { status: 'settled', deliveryPhotoId: a.photoId },
        $push: { history: { $each: [{ status: 'delivered', at: now, actor: partnerId }, { status: 'settled', at: now, actor: 'system' }] } },
      },
      { session },
    );
    if (!done.matchedCount) throw new HttpError(409, 'wrong_step');
    await c.partners.updateOne({ _id: partnerId, activeJobId: job._id }, { $set: { activeJobId: null } }, { session });
    await releaseCourier(tx, {
      customerId: job.customerId, partnerId, jobId: job._id,
      totalKobo: job.price.totalKobo, partnerEarningKobo: job.partnerEarningKobo!,
    });
  });
  return (await jobs.findOne({ _id: job._id }))!;
}

/** A rider who has not collected the parcel may give the job back. It goes to someone else. */
export async function release(d: Database, partnerId: string, reason: string): Promise<void> {
  await withTransaction(d, async (tx) => {
    const c = col(tx.db);
    const now = new Date();
    const job = await c.jobs.findOneAndUpdate(
      { partnerId, status: { $in: ['assigned', 'at_pickup'] } },
      {
        $set: { status: 'matching' },
        $unset: { partnerId: '', partnerEarningKobo: '', deliveryCode: '', codeTries: '' },
        $push: { history: { status: 'matching', at: now, actor: partnerId } },
      },
      { session: tx.session },
    );
    if (!job) throw new HttpError(409, 'cannot_release_now');
    await c.partners.updateOne({ _id: partnerId }, { $set: { activeJobId: null } }, { session: tx.session });
    await c.audit.insertOne(
      { actorId: partnerId, actorRole: 'rider', action: 'release_job', target: job._id, before: job.status, after: reason, createdAt: now },
      { session: tx.session },
    );
  });
}
