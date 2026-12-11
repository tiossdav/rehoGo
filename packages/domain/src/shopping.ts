import { applyBps, assertKobo, type Kobo, MoneyError } from './money.ts';

export class OverLimitError extends MoneyError {}

export interface ShoppingQuoteInput {
  estimateKobo: Kobo;
  /** Buffer in basis points of the estimate. 1000 = 10%. A setting, never a constant. */
  bufferBps: number;
  serviceFeeKobo: Kobo;
  deliveryFeeKobo: Kobo;
}

export interface ShoppingQuote {
  estimateKobo: Kobo;
  bufferKobo: Kobo;
  serviceFeeKobo: Kobo;
  deliveryFeeKobo: Kobo;
  /** What the customer pays before work starts. */
  totalKobo: Kobo;
  /** The most the shopper may spend on items without customer approval. */
  authorisedLimitKobo: Kobo;
}

export function quoteShopping(i: ShoppingQuoteInput): ShoppingQuote {
  assertKobo(i.estimateKobo, 'estimate');
  assertKobo(i.serviceFeeKobo, 'service fee');
  assertKobo(i.deliveryFeeKobo, 'delivery fee');
  if (i.estimateKobo <= 0) throw new MoneyError('Estimate must be above zero');
  const bufferKobo = applyBps(i.estimateKobo, i.bufferBps);
  return {
    estimateKobo: i.estimateKobo,
    bufferKobo,
    serviceFeeKobo: i.serviceFeeKobo,
    deliveryFeeKobo: i.deliveryFeeKobo,
    totalKobo: i.estimateKobo + bufferKobo + i.serviceFeeKobo + i.deliveryFeeKobo,
    authorisedLimitKobo: i.estimateKobo + bufferKobo,
  };
}

/**
 * Called before a shopper records a purchase.
 * Anything that would pass the limit (including approved extras) needs the customer first.
 */
export function checkPurchase(args: {
  spentSoFarKobo: Kobo;
  priceKobo: Kobo;
  authorisedLimitKobo: Kobo;
  approvedExtraKobo?: Kobo;
}): 'ok' | 'needs_approval' {
  const { spentSoFarKobo, priceKobo, authorisedLimitKobo, approvedExtraKobo = 0 } = args;
  [spentSoFarKobo, priceKobo, authorisedLimitKobo, approvedExtraKobo].forEach((v) => assertKobo(v));
  if (priceKobo <= 0) throw new MoneyError('Price must be above zero');
  return spentSoFarKobo + priceKobo <= authorisedLimitKobo + approvedExtraKobo ? 'ok' : 'needs_approval';
}

export interface Reconciliation {
  itemsActualKobo: Kobo;
  finalCostKobo: Kobo;
  /** Returned to the customer. */
  refundKobo: Kobo;
}

/** `paidKobo` is everything the customer paid, including any approved extra. */
export function reconcileShopping(args: {
  paidKobo: Kobo;
  itemsActualKobo: Kobo;
  serviceFeeKobo: Kobo;
  deliveryFeeKobo: Kobo;
  authorisedLimitKobo: Kobo;
  approvedExtraKobo?: Kobo;
}): Reconciliation {
  const { paidKobo, itemsActualKobo, serviceFeeKobo, deliveryFeeKobo, authorisedLimitKobo, approvedExtraKobo = 0 } = args;
  [paidKobo, itemsActualKobo, serviceFeeKobo, deliveryFeeKobo, authorisedLimitKobo, approvedExtraKobo].forEach((v) =>
    assertKobo(v),
  );
  if (itemsActualKobo > authorisedLimitKobo + approvedExtraKobo) {
    throw new OverLimitError('Items cost more than the amount the customer authorised');
  }
  const finalCostKobo = itemsActualKobo + serviceFeeKobo + deliveryFeeKobo;
  const refundKobo = paidKobo - finalCostKobo;
  if (refundKobo < 0) throw new MoneyError('Final cost is more than the customer paid');
  return { itemsActualKobo, finalCostKobo, refundKobo };
}
