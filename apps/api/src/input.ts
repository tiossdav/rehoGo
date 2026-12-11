import { inLagos } from './courier/distance.ts';
import { body, HttpError } from './http.ts';
import type { Place } from './schema.ts';

/* Checks for values that arrive from a client. */

export function text(value: unknown, code: string, min: number, max: number): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < min || s.length > max) throw new HttpError(400, code);
  return s;
}

/** A positive whole number of kobo, at most ₦10,000,000. */
export function amount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 1_000_000_000) {
    throw new HttpError(400, 'invalid_amount');
  }
  return value;
}

export function place(value: unknown, field: string): Place {
  const p = body({ body: value });
  const { lat, lng } = p;
  if (typeof lat !== 'number' || typeof lng !== 'number') throw new HttpError(400, `invalid_${field}`);
  if (!inLagos({ lat, lng })) throw new HttpError(400, `${field}_outside_lagos`);
  return {
    lat, lng,
    address: text(p.address, `invalid_${field}`, 3, 200),
    landmark: p.landmark ? text(p.landmark, `invalid_${field}`, 1, 120) : null,
  };
}
