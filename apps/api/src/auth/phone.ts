/** Accepts 0803…, 234803… or +234803…, with spaces or dashes. Returns +234XXXXXXXXXX or null. */
export function normalisePhone(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const digits = input.replace(/[\s()-]/g, '');
  const match = /^(?:\+234|234|0)([789]\d{9})$/.exec(digits);
  return match ? `+234${match[1]}` : null;
}
