export type JobKind = 'courier' | 'shopping';

export const COURIER_STATES = [
  'draft', 'paid', 'matching', 'no_partner', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff',
  'receiver_unavailable', 'delivered', 'settled', 'returned', 'cancelled', 'disputed',
] as const;

export const SHOPPING_STATES = [
  'draft', 'paid', 'matching', 'no_partner', 'assigned', 'shopping', 'awaiting_approval', 'receipt_verified',
  'on_the_way', 'at_dropoff', 'receiver_unavailable', 'delivered', 'reconciled', 'returned', 'cancelled', 'disputed',
] as const;

export type CourierState = (typeof COURIER_STATES)[number];
export type ShoppingState = (typeof SHOPPING_STATES)[number];
export type JobState = CourierState | ShoppingState;

type Graph = Record<string, readonly string[]>;

/**
 * Rules encoded here:
 * - Partner search (`matching`) starts only from `paid`, or when a job is sent back to search.
 * - `draft` can never reach `assigned`: no work before payment.
 * - Money states (`settled`, `reconciled`) follow `delivered`, which needs the delivery code.
 */
const COURIER: Graph = {
  draft: ['paid', 'cancelled'],
  paid: ['matching', 'cancelled'],
  matching: ['assigned', 'no_partner', 'cancelled'],
  no_partner: ['matching', 'cancelled'],
  assigned: ['at_pickup', 'matching', 'cancelled'],
  at_pickup: ['picked_up', 'matching', 'cancelled'],
  picked_up: ['at_dropoff', 'disputed'],
  at_dropoff: ['delivered', 'receiver_unavailable', 'disputed'],
  receiver_unavailable: ['at_dropoff', 'returned'],
  delivered: ['settled', 'disputed'],
  settled: ['disputed'],
  returned: [],
  cancelled: [],
  disputed: ['settled', 'cancelled'],
};

const SHOPPING: Graph = {
  draft: ['paid', 'cancelled'],
  paid: ['matching', 'cancelled'],
  matching: ['assigned', 'no_partner', 'cancelled'],
  no_partner: ['matching', 'cancelled'],
  assigned: ['shopping', 'matching', 'cancelled'],
  shopping: ['awaiting_approval', 'receipt_verified', 'cancelled'],
  awaiting_approval: ['shopping', 'cancelled'],
  receipt_verified: ['on_the_way'],
  on_the_way: ['at_dropoff', 'disputed'],
  at_dropoff: ['delivered', 'receiver_unavailable', 'disputed'],
  receiver_unavailable: ['at_dropoff', 'returned'],
  delivered: ['reconciled', 'disputed'],
  reconciled: ['disputed'],
  returned: [],
  cancelled: [],
  disputed: ['reconciled', 'cancelled'],
};

const GRAPHS: Record<JobKind, Graph> = { courier: COURIER, shopping: SHOPPING };

export class InvalidTransitionError extends Error {}

export function canTransition(kind: JobKind, from: string, to: string): boolean {
  const next = GRAPHS[kind][from];
  return next !== undefined && next.includes(to);
}

export function assertTransition(kind: JobKind, from: string, to: string): void {
  if (!canTransition(kind, from, to)) {
    throw new InvalidTransitionError(`${kind} job cannot move from ${from} to ${to}`);
  }
}

export function nextStates(kind: JobKind, from: string): readonly string[] {
  return GRAPHS[kind][from] ?? [];
}

/** A job in a state with no way out. */
export function isTerminal(kind: JobKind, state: string): boolean {
  return nextStates(kind, state).length === 0;
}
