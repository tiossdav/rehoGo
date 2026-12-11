import { assertKobo } from '@logistics/domain';
import type { Database } from '../db.ts';
import { HttpError } from '../http.ts';
import { col } from '../schema.ts';

const KEY = 'shopping_settings';

export interface ShoppingSettings {
  bufferBps: number;
  serviceFeeKobo: number;
  /** Flat for now. */
  deliveryFeeKobo: number;
  /** Shopper's share of service fee plus delivery fee. */
  shopperShareBps: number;
  priceList: { id: string; name: string; unit: string; priceKobo: number }[];
}

export async function getShoppingSettings(d: Database): Promise<ShoppingSettings | null> {
  const row = await col(d.db).settings.findOne({ _id: KEY });
  return (row?.value as ShoppingSettings | undefined) ?? null;
}

function validate(s: ShoppingSettings) {
  const bps = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000;
  if (!bps(s.bufferBps) || !bps(s.shopperShareBps) || !Array.isArray(s.priceList)) throw new HttpError(400, 'invalid_settings');
  try {
    for (const v of [s.serviceFeeKobo, s.deliveryFeeKobo, ...s.priceList.map((p) => p.priceKobo)]) {
      assertKobo(v);
      if (v < 0) throw new Error('negative');
    }
  } catch {
    throw new HttpError(400, 'invalid_settings');
  }
  if (s.serviceFeeKobo + s.deliveryFeeKobo <= 0 || s.priceList.some((p) => !p.id || !p.name || !p.unit)) {
    throw new HttpError(400, 'invalid_settings');
  }
}

export async function setShoppingSettings(d: Database, value: ShoppingSettings, actor: { id: string | null; role: string }) {
  validate(value);
  const before = await getShoppingSettings(d);
  await col(d.db).settings.updateOne({ _id: KEY }, { $set: { value, updatedBy: actor.id, updatedAt: new Date() } }, { upsert: true });
  await col(d.db).audit.insertOne({
    actorId: actor.id, actorRole: actor.role, action: 'set_shopping_settings', target: KEY, before, after: value, createdAt: new Date(),
  });
}
