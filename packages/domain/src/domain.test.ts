import { describe, expect, it } from 'vitest';
import {
  applyBps, canTransition, checkPurchase, COURIER_STATES, formatNaira, InvalidTransitionError, assertTransition,
  MoneyError, naira, nextStates, OverLimitError, quoteCourier, quoteShopping, reconcileShopping,
  SHOPPING_STATES, type CourierSettings,
} from './index.ts';

// Illustrative sample values from the design brief. Not business policy.
const SAMPLE_COURIER: CourierSettings = {
  distanceBands: [
    { upToKm: 5, feeKobo: naira(1200) },
    { upToKm: 10, feeKobo: naira(1900) },
    { upToKm: 20, feeKobo: naira(2600) },
    { upToKm: null, feeKobo: naira(3500) },
  ],
  parcelMultiplierBps: { small: 8000, medium: 10000, large: 13000, xlarge: 16000 },
  bookingFeeKobo: naira(200),
};

describe('money', () => {
  it('formats naira with separators and no decimals', () => {
    expect(formatNaira(naira(30250))).toBe('₦30,250');
    expect(formatNaira(naira(200))).toBe('₦200');
    expect(formatNaira(naira(-4250))).toBe('-₦4,250');
  });
  it('refuses to hide kobo', () => {
    expect(() => formatNaira(12345)).toThrow(MoneyError);
  });
  it('rejects non-integers', () => {
    expect(() => naira(10.5)).toThrow(MoneyError);
    expect(() => applyBps(100.5, 1000)).toThrow(MoneyError);
  });
  it('rounds percentages to whole naira, halves up', () => {
    expect(applyBps(naira(24555), 1000)).toBe(naira(2456)); // 2,455.5
    expect(applyBps(naira(24500), 1000)).toBe(naira(2450));
  });
});

describe('courier quote', () => {
  it('matches the brief sample: Yaba to Lekki Phase 1, 14.2 km = ₦2,800', () => {
    const q = quoteCourier(SAMPLE_COURIER, 14.2, 'medium');
    expect(q).toEqual({ deliveryFeeKobo: naira(2600), bookingFeeKobo: naira(200), totalKobo: naira(2800) });
  });
  it('applies the parcel multiplier', () => {
    expect(quoteCourier(SAMPLE_COURIER, 14.2, 'large').deliveryFeeKobo).toBe(naira(3380));
  });
  it('uses the open-ended band past the last limit', () => {
    expect(quoteCourier(SAMPLE_COURIER, 45, 'medium').deliveryFeeKobo).toBe(naira(3500));
  });
  it('treats a band limit as inclusive', () => {
    expect(quoteCourier(SAMPLE_COURIER, 10, 'medium').deliveryFeeKobo).toBe(naira(1900));
  });
  it('rejects bad distance and bad settings', () => {
    expect(() => quoteCourier(SAMPLE_COURIER, 0, 'small')).toThrow(MoneyError);
    expect(() =>
      quoteCourier({ ...SAMPLE_COURIER, distanceBands: [{ upToKm: 5, feeKobo: 100 }] }, 3, 'small'),
    ).toThrow(MoneyError);
  });
});

describe('shopping', () => {
  const quote = quoteShopping({
    estimateKobo: naira(24500), bufferBps: 1000, serviceFeeKobo: naira(1800), deliveryFeeKobo: naira(1500),
  });

  it('matches the brief sample: total paid ₦30,250', () => {
    expect(quote.bufferKobo).toBe(naira(2450));
    expect(quote.totalKobo).toBe(naira(30250));
    expect(quote.authorisedLimitKobo).toBe(naira(26950));
  });

  it('reconciles the brief sample: final ₦26,000, ₦4,250 returned', () => {
    const r = reconcileShopping({
      paidKobo: quote.totalKobo, itemsActualKobo: naira(22700), serviceFeeKobo: naira(1800),
      deliveryFeeKobo: naira(1500), authorisedLimitKobo: quote.authorisedLimitKobo,
    });
    expect(r).toEqual({ itemsActualKobo: naira(22700), finalCostKobo: naira(26000), refundKobo: naira(4250) });
  });

  it('a shopper cannot pass the limit without approval', () => {
    const base = { authorisedLimitKobo: naira(26950) };
    expect(checkPurchase({ ...base, spentSoFarKobo: naira(20000), priceKobo: naira(6950) })).toBe('ok');
    expect(checkPurchase({ ...base, spentSoFarKobo: naira(20000), priceKobo: naira(6951) })).toBe('needs_approval');
    expect(
      checkPurchase({ ...base, spentSoFarKobo: naira(20000), priceKobo: naira(6951), approvedExtraKobo: naira(100) }),
    ).toBe('ok');
  });

  it('refuses to reconcile items above the authorised limit', () => {
    expect(() =>
      reconcileShopping({
        paidKobo: quote.totalKobo, itemsActualKobo: naira(27000), serviceFeeKobo: naira(1800),
        deliveryFeeKobo: naira(1500), authorisedLimitKobo: quote.authorisedLimitKobo,
      }),
    ).toThrow(OverLimitError);
  });

  it('allows items above the limit once the customer approved and paid the extra', () => {
    const r = reconcileShopping({
      paidKobo: quote.totalKobo + naira(1000), itemsActualKobo: naira(27500), serviceFeeKobo: naira(1800),
      deliveryFeeKobo: naira(1500), authorisedLimitKobo: quote.authorisedLimitKobo, approvedExtraKobo: naira(1000),
    });
    expect(r.refundKobo).toBe(naira(30250 + 1000 - 27500 - 1800 - 1500));
  });
});

describe('job states', () => {
  it('no partner search before payment', () => {
    expect(canTransition('courier', 'draft', 'matching')).toBe(false);
    expect(canTransition('shopping', 'draft', 'assigned')).toBe(false);
    expect(canTransition('courier', 'paid', 'matching')).toBe(true);
  });
  it('a shopping job cannot go on the road before receipts are verified', () => {
    expect(canTransition('shopping', 'shopping', 'on_the_way')).toBe(false);
    expect(canTransition('shopping', 'receipt_verified', 'on_the_way')).toBe(true);
  });
  it('cancelled is final', () => {
    expect(nextStates('courier', 'cancelled')).toEqual([]);
  });
  it('every target state is a known state', () => {
    for (const s of COURIER_STATES) nextStates('courier', s).forEach((t) => expect(COURIER_STATES).toContain(t));
    for (const s of SHOPPING_STATES) nextStates('shopping', s).forEach((t) => expect(SHOPPING_STATES).toContain(t));
  });
  it('throws on a bad move', () => {
    expect(() => assertTransition('courier', 'draft', 'delivered')).toThrow(InvalidTransitionError);
  });
});
