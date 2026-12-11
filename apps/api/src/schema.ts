import type { CourierQuote, JobState, ParcelSize } from '@logistics/domain';
import type { Db } from 'mongodb';
import type { ShoppingDoc } from './shopping/types.ts';
import type { AccountKind } from './ledger/accounts.ts';

/*
 * Collections, indexes and the rules the database itself enforces.
 * With MongoDB some guarantees live here as validators; the rest are in ledger.ts.
 */

export interface UserDoc {
  _id: string;
  phone: string;
  fullName: string | null;
  roles: Role[];
  blocked: boolean;
  createdAt: Date;
}

export const ADMIN_ROLES = ['admin_super', 'admin_operations', 'admin_finance', 'admin_support'] as const;
export type Role = 'customer' | 'rider' | 'shopper' | (typeof ADMIN_ROLES)[number];

/** One pending sign-in code per phone. Only a keyed hash of the code is kept. */
export interface OtpDoc {
  _id: string; // phone
  codeHash: string;
  expiresAt: Date;
  sentAt: Date;
  tries: number;
  windowStart: Date;
  sentInWindow: number;
  removeAt: Date;
}

export interface SessionDoc {
  _id: string; // hash of the token
  userId: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface AccountDoc {
  _id: string; // a readable code, e.g. "user:<id>:available"
  kind: AccountKind;
  ownerId: string | null;
  /** Clearing accounts mirror the outside world and may go negative. Wallets may not. */
  allowNegative: boolean;
  /** A cache of the sum of this account's journal entries, changed only inside the journal's transaction. */
  balanceKobo: number;
  createdAt: Date;
}

export interface JournalEntryDoc {
  accountId: string;
  amountKobo: number;
}

export interface JournalDoc {
  _id: string;
  idempotencyKey: string;
  kind: string;
  jobId: string | null;
  reference: string | null;
  payloadHash: string;
  entries: JournalEntryDoc[];
  createdAt: Date;
}

export interface SettingDoc {
  _id: string;
  value: unknown;
  updatedBy: string | null;
  updatedAt: Date;
}

export interface AuditDoc {
  actorId: string | null;
  actorRole: string;
  action: string;
  target: string;
  before: unknown;
  after: unknown;
  createdAt: Date;
}

export type PaymentStatus = 'created' | 'pending' | 'success' | 'failed' | 'closed' | 'review';

/** Money coming in through OPay. `_id` is our reference, sent to OPay. */
export interface PaymentDoc {
  _id: string;
  userId: string;
  purpose: 'top_up' | 'job';
  jobId: string | null;
  amountKobo: number;
  status: PaymentStatus;
  orderNo: string | null;
  cashierUrl: string | null;
  /** Set for in-app bank transfer: where the customer sends the money. */
  transfer?: { accountNumber: string; bankName: string; expiresAt: Date };
  note: string | null;
  refundedKobo: number;
  creditedAt: Date | null;
  createdAt: Date;
}

/** Money going back through OPay. `_id` is our refund reference. */
export interface RefundDoc {
  _id: string;
  paymentId: string;
  userId: string;
  jobId: string | null;
  amountKobo: number;
  status: 'pending' | 'success' | 'failed';
  note: string | null;
  createdAt: Date;
}

export interface Place {
  lat: number;
  lng: number;
  address: string;
  landmark: string | null;
}

export interface QuoteDoc {
  _id: string;
  customerId: string;
  pickup: Place;
  dropoff: Place;
  size: ParcelSize;
  distanceKm: number;
  price: CourierQuote;
  expiresAt: Date;
}

export interface JobDoc extends Omit<QuoteDoc, 'expiresAt'> {
  kind: 'courier';
  status: JobState;
  history: { status: JobState; at: Date; actor: string }[];
  receiver: { name: string; phone: string };
  description: string;
  paidAt: Date | null;
  createdAt: Date;
  // Set once a rider accepts.
  partnerId?: string;
  partnerEarningKobo?: number;
  /** Shown to the customer and sent to the receiver. Never sent to the rider. */
  deliveryCode?: string;
  codeTries?: number;
  pickupPhotoId?: string;
  deliveryPhotoId?: string;
}

export interface PartnerDoc {
  _id: string; // user id
  /** One role per account (PRD P3). */
  role: 'rider' | 'shopper';
  status: 'pending_review' | 'approved' | 'rejected';
  rejectionReason: string | null;
  fullName: string;
  guarantor: { name: string; phone: string };
  vehicle: { type: string; plate: string } | null;
  bank: { bankCode: string; accountNumber: string };
  idDocumentFileId: string;
  vehiclePapersFileId: string | null;
  submittedAt: Date;
  online: boolean;
  location?: { lat: number; lng: number };
  locationAt?: Date;
  activeJobId: string | null;
}

export interface OfferDoc {
  _id: string;
  kind: 'courier' | 'shopping';
  jobId: string;
  partnerId: string;
  status: 'offered' | 'accepted' | 'declined' | 'expired';
  earningKobo: number;
  expiresAt: Date;
}

export interface FileDoc {
  _id: string;
  ownerId: string;
  type: string;
  createdAt: Date;
}

export const col = (db: Db) => ({
  shopping: db.collection<ShoppingDoc>('shopping_orders'),
  partners: db.collection<PartnerDoc>('partners'),
  offers: db.collection<OfferDoc>('offers'),
  files: db.collection<FileDoc>('files'),
  quotes: db.collection<QuoteDoc>('quotes'),
  jobs: db.collection<JobDoc>('jobs'),
  otps: db.collection<OtpDoc>('otps'),
  sessions: db.collection<SessionDoc>('sessions'),
  payments: db.collection<PaymentDoc>('payments'),
  refunds: db.collection<RefundDoc>('refunds'),
  users: db.collection<UserDoc>('users'),
  accounts: db.collection<AccountDoc>('accounts'),
  journals: db.collection<JournalDoc>('journals'),
  settings: db.collection<SettingDoc>('settings'),
  audit: db.collection<AuditDoc>('audit_log'),
});

const VALIDATORS = {
  users: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['phone'],
      properties: { phone: { bsonType: 'string', pattern: '^\\+234[0-9]{10}$' } },
    },
  },
  // A wallet can never hold a negative balance, even if application code is wrong.
  accounts: { $expr: { $or: [{ $eq: ['$allowNegative', true] }, { $gte: ['$balanceKobo', 0] }] } },
  // A journal moves money between at least two accounts and adds up to zero.
  journals: {
    $expr: {
      $and: [
        { $isArray: '$entries' },
        { $gte: [{ $size: '$entries' }, 2] },
        { $eq: [{ $sum: '$entries.amountKobo' }, 0] },
      ],
    },
  },
} as const;

async function ensureCollection(db: Db, name: keyof typeof VALIDATORS): Promise<void> {
  const exists = (await db.listCollections({ name }).toArray()).length > 0;
  const options = { validator: VALIDATORS[name], validationLevel: 'strict', validationAction: 'error' } as const;
  if (exists) await db.command({ collMod: name, ...options });
  else await db.createCollection(name, options);
}

/** Safe to run every time the server starts. */
export async function ensureSchema(db: Db): Promise<void> {
  for (const name of ['users', 'accounts', 'journals'] as const) await ensureCollection(db, name);
  const c = col(db);
  await c.users.createIndex({ phone: 1 }, { unique: true });
  await c.journals.createIndex({ idempotencyKey: 1 }, { unique: true });
  await c.journals.createIndex({ jobId: 1 });
  await c.journals.createIndex({ 'entries.accountId': 1 });
  await c.audit.createIndex({ createdAt: -1 });
  await c.payments.createIndex({ userId: 1, createdAt: -1 });
  await c.payments.createIndex({ status: 1 });
  await c.refunds.createIndex({ paymentId: 1 });
  // MongoDB removes expired rows by itself.
  await c.otps.createIndex({ removeAt: 1 }, { expireAfterSeconds: 0 });
  await c.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await c.sessions.createIndex({ userId: 1 });
  await c.jobs.createIndex({ customerId: 1, createdAt: -1 });
  await c.jobs.createIndex({ status: 1 });
  await c.jobs.createIndex({ partnerId: 1, status: 1 });
  // At most one live offer per job and per rider.
  await c.offers.createIndex({ jobId: 1 }, { unique: true, partialFilterExpression: { status: 'offered' }, name: 'live_job' });
  await c.offers.createIndex({ partnerId: 1 }, { unique: true, partialFilterExpression: { status: 'offered' }, name: 'live_rider' });
  await c.partners.createIndex({ status: 1, online: 1 });
  await c.shopping.createIndex({ customerId: 1, createdAt: -1 });
  await c.shopping.createIndex({ status: 1 });
  await c.shopping.createIndex({ partnerId: 1, status: 1 });
  await c.quotes.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}
