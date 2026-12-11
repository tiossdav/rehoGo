import type { Database } from '../db.ts';
import { HttpError } from '../http.ts';
import { col } from '../schema.ts';

const KEY = 'courier_rider_share_bps';

export async function getRiderShareBps(d: Database): Promise<number | null> {
  const row = await col(d.db).settings.findOne({ _id: KEY });
  return typeof row?.value === 'number' ? row.value : null;
}

/** The rider's share of the delivery fee. The booking fee stays with the platform. 7000 = 70%. */
export async function setRiderShareBps(d: Database, bps: unknown, actor: { id: string | null; role: string }) {
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new HttpError(400, 'invalid_share');
  const before = await getRiderShareBps(d);
  await col(d.db).settings.updateOne({ _id: KEY }, { $set: { value: bps, updatedBy: actor.id, updatedAt: new Date() } }, { upsert: true });
  await col(d.db).audit.insertOne({
    actorId: actor.id, actorRole: actor.role, action: 'set_rider_share', target: KEY, before, after: bps, createdAt: new Date(),
  });
}
