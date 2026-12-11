import { applyBps, assertKobo, type Kobo, MoneyError } from './money.ts';

export const PARCEL_SIZES = ['small', 'medium', 'large', 'xlarge'] as const;
export type ParcelSize = (typeof PARCEL_SIZES)[number];

/** Admin-editable. Never hard-code values; load from settings. */
export interface CourierSettings {
  /** Ascending. The last band has upToKm null (no upper limit). */
  distanceBands: { upToKm: number | null; feeKobo: Kobo }[];
  parcelMultiplierBps: Record<ParcelSize, number>;
  bookingFeeKobo: Kobo;
}

export interface CourierQuote {
  deliveryFeeKobo: Kobo;
  bookingFeeKobo: Kobo;
  totalKobo: Kobo;
}

export function validateCourierSettings(s: CourierSettings): void {
  if (s.distanceBands.length === 0) throw new MoneyError('At least one distance band is required');
  let previous = 0;
  s.distanceBands.forEach((band, i) => {
    assertKobo(band.feeKobo, 'band fee');
    const last = i === s.distanceBands.length - 1;
    if (last !== (band.upToKm === null)) throw new MoneyError('Only the last band may be open-ended');
    if (band.upToKm !== null) {
      if (band.upToKm <= previous) throw new MoneyError('Distance bands must be ascending');
      previous = band.upToKm;
    }
  });
  for (const size of PARCEL_SIZES) {
    const bps = s.parcelMultiplierBps[size];
    if (!Number.isSafeInteger(bps) || bps <= 0) throw new MoneyError(`Missing multiplier for ${size}`);
  }
  assertKobo(s.bookingFeeKobo, 'booking fee');
}

export function quoteCourier(settings: CourierSettings, distanceKm: number, size: ParcelSize): CourierQuote {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) throw new MoneyError('Distance must be above zero');
  validateCourierSettings(settings);
  const band = settings.distanceBands.find((b) => b.upToKm === null || distanceKm <= b.upToKm);
  if (!band) throw new MoneyError('No distance band matches');
  const deliveryFeeKobo = applyBps(band.feeKobo, settings.parcelMultiplierBps[size]);
  return {
    deliveryFeeKobo,
    bookingFeeKobo: settings.bookingFeeKobo,
    totalKobo: deliveryFeeKobo + settings.bookingFeeKobo,
  };
}
