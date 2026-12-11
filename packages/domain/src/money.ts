/** All money is whole kobo (1 naira = 100 kobo), stored as an integer. Never floats. */
export type Kobo = number;

export class MoneyError extends Error {}

export function assertKobo(value: number, label = 'amount'): void {
  if (!Number.isSafeInteger(value)) {
    throw new MoneyError(`${label} must be a whole number of kobo, got ${value}`);
  }
}

/** Whole naira to kobo. */
export function naira(wholeNaira: number): Kobo {
  if (!Number.isSafeInteger(wholeNaira)) {
    throw new MoneyError(`naira() takes whole naira, got ${wholeNaira}`);
  }
  return wholeNaira * 100;
}

/** Round kobo to the nearest whole naira, halves round up. Prices shown to users have no decimals. */
export function roundToNaira(kobo: Kobo): Kobo {
  assertKobo(kobo);
  return Math.floor((kobo + 50) / 100) * 100;
}

/** value × bps / 10,000, rounded to the nearest whole naira. 10% = 1000 bps. */
export function applyBps(kobo: Kobo, bps: number): Kobo {
  assertKobo(kobo);
  if (!Number.isSafeInteger(bps) || bps < 0) throw new MoneyError(`bps must be a non-negative integer, got ${bps}`);
  return roundToNaira(Math.floor((kobo * bps + 5000) / 10000));
}

const grouping = new Intl.NumberFormat('en-NG', { maximumFractionDigits: 0 });

/** "₦30,250". No decimals. Throws if the amount has kobo, so no value is silently hidden. */
export function formatNaira(kobo: Kobo): string {
  assertKobo(kobo);
  if (kobo % 100 !== 0) throw new MoneyError(`${kobo} kobo is not a whole naira amount`);
  const whole = Math.abs(kobo) / 100;
  return `${kobo < 0 ? '-' : ''}₦${grouping.format(whole)}`;
}
