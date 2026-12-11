export interface Point { lat: number; lng: number }

/** Road distance in km between two points. Swap in Google Maps or Mapbox behind this type. */
export type Distance = (from: Point, to: Point) => Promise<number>;

/** A rough box around Lagos State. A real zone map replaces this when zones are built. */
export const inLagos = (p: Point) => p.lat >= 6.35 && p.lat <= 6.75 && p.lng >= 2.7 && p.lng <= 4.4;

/**
 * TEMPORARY, development only: straight-line distance × 1.3. Lagos bridges and traffic make real
 * road distance very different, so this must not price real orders.
 */
export const estimatedDistance: Distance = async (a, b) => {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return Math.round(2 * 6371 * Math.asin(Math.sqrt(h)) * 1.3 * 10) / 10;
};
