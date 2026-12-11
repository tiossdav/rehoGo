import type { ShoppingQuote, ShoppingState } from '@logistics/domain';
import type { Place } from '../schema.ts';

export const SUBSTITUTION = ['similar', 'ask', 'none'] as const;

export interface ShoppingItem {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  estimateKobo: number;
  note: string | null;
  substitution: (typeof SUBSTITUTION)[number];
  status: 'pending' | 'bought' | 'unavailable';
  priceKobo?: number;
  substituteName?: string;
  photoId?: string;
  /** What the customer agreed to when asked. */
  approved?: { priceKobo: number; substituteName: string | null };
}

export interface ShoppingDoc {
  _id: string;
  customerId: string;
  status: ShoppingState;
  history: { status: ShoppingState; at: Date; actor: string }[];
  store: Place;
  dropoff: Place;
  receiver: { name: string; phone: string };
  items: ShoppingItem[];
  price: ShoppingQuote;
  /** Extra the customer approved and paid after the first payment. */
  approvedExtraKobo: number;
  /** Money actually sent to the shopper. The shopper can never spend more than this. */
  floatSentKobo: number;
  approval: { itemId: string; priceKobo: number; substituteName: string | null; expiresAt: Date } | null;
  receiptIds: string[];
  needsReview: boolean;
  paidAt: Date | null;
  createdAt: Date;
  /** Changes on every item or money update, so two requests cannot overwrite each other. */
  version: number;
  partnerId?: string;
  partnerEarningKobo?: number;
  deliveryCode?: string;
  codeTries?: number;
  deliveryPhotoId?: string;
}
