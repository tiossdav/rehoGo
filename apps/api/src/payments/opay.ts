import { createHmac, timingSafeEqual } from 'node:crypto';

/*
 * OPay Checkout (Nigeria). Docs: https://documentation.opaycheckout.com/
 * Amounts are in kobo, which matches our ledger.
 */

export interface OpayConfig {
  merchantId: string;
  publicKey: string;
  secretKey: string;
  baseUrl: string;
  returnUrl: string;
  callbackUrl: string;
}

export type OpayStatus = 'INITIAL' | 'PENDING' | 'SUCCESS' | 'FAIL' | 'CLOSE';

/** OPay answered and said no. */
export class OpayError extends Error {
  constructor(public code: string, message: string) {
    super(`OPay ${code}: ${message}`);
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sortKeys(v)]),
  );
}

/** The exact bytes sent and signed: keys in alphabetical order. */
export const canonicalJson = (body: object): string => JSON.stringify(sortKeys(body));

export const signRequest = (json: string, secretKey: string): string =>
  createHmac('sha512', secretKey).update(json).digest('hex');

export interface CallbackPayload {
  amount: string;
  currency: string;
  reference: string;
  refunded: boolean | string;
  status: string;
  timestamp: string;
  token?: string | null;
  transactionId: string;
}

/** Callbacks use HMAC-SHA3-512 over this exact template (the field is still named `sha512`). */
export function callbackSignature(p: CallbackPayload, secretKey: string): string {
  const refunded = p.refunded === true || p.refunded === 'true' ? 't' : 'f';
  const text =
    `{Amount:"${p.amount}",Currency:"${p.currency}",Reference:"${p.reference}",Refunded:${refunded},` +
    `Status:"${p.status}",Timestamp:"${p.timestamp}",Token:"${p.token ?? ''}",TransactionID:"${p.transactionId}"}`;
  return createHmac('sha3-512', secretKey).update(text).digest('hex');
}

/** Returns the payload only if the signature is genuine. */
export function verifyCallback(body: unknown, secretKey: string): CallbackPayload | null {
  const b = body as { payload?: CallbackPayload; sha512?: unknown } | undefined;
  if (!b?.payload || typeof b.sha512 !== 'string' || typeof b.payload.reference !== 'string') return null;
  const expected = Buffer.from(callbackSignature(b.payload, secretKey));
  const given = Buffer.from(b.sha512.toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given) ? b.payload : null;
}

export function createOpayClient(config: OpayConfig, fetchImpl: typeof fetch = fetch) {
  async function call<T>(path: string, body: object, auth: 'public_key' | 'signature'): Promise<T> {
    const json = canonicalJson(body);
    const token = auth === 'public_key' ? config.publicKey : signRequest(json, config.secretKey);
    const res = await fetchImpl(`${config.baseUrl}/api/v1/international/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, MerchantId: config.merchantId, 'Content-Type': 'application/json' },
      body: json,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`OPay HTTP ${res.status}`);
    const reply = (await res.json()) as { code?: string; message?: string; data?: T };
    if (reply.code !== '00000' || !reply.data) throw new OpayError(reply.code ?? 'unknown', reply.message ?? '');
    return reply.data;
  }

  return {
    config,

    /** Hosted checkout page: card, bank transfer, USSD, bank account and OPay wallet. */
    createCheckout(a: { reference: string; amountKobo: number; description: string; userId: string }) {
      return call<{ orderNo: string; cashierUrl: string; status: OpayStatus }>(
        'cashier/create',
        {
          reference: a.reference,
          country: 'NG',
          amount: { total: a.amountKobo, currency: 'NGN' },
          returnUrl: config.returnUrl,
          callbackUrl: config.callbackUrl,
          expireAt: 30,
          userInfo: { userId: a.userId },
          product: { name: a.description, description: a.description },
        },
        'public_key',
      );
    },

    /** An account number to show in the app. The customer transfers the exact amount to it. */
    createBankTransfer(a: { reference: string; amountKobo: number; description: string; userId: string }) {
      return call<{
        orderNo: string;
        status: OpayStatus;
        nextAction: { transferAccountNumber: string; transferBankName: string; expiredTimestamp: number | string };
      }>(
        'payment/create',
        {
          reference: a.reference,
          country: 'NG',
          payMethod: 'BankTransfer',
          amount: { total: a.amountKobo, currency: 'NGN' },
          callbackUrl: config.callbackUrl,
          expireAt: 30,
          userInfo: { userId: a.userId },
          product: { name: a.description, description: a.description },
        },
        'signature',
      );
    },

    // OPay's docs disagree on this call's auth (public key vs signature). Its samples sign. Confirm in sandbox.
    queryPayment(reference: string) {
      return call<{ reference: string; status: OpayStatus; amount: { total: number; currency: string } }>(
        'cashier/status',
        { reference, country: 'NG' },
        'signature',
      );
    },

    createRefund(a: {
      reference: string; originalReference: string; amountKobo: number;
      bank?: { bankCode: string; bankAccountNo: string };
    }) {
      return call<{ orderStatus: OpayStatus }>(
        'payment/refund/create',
        {
          reference: a.reference,
          originalReference: a.originalReference,
          country: 'NG',
          amount: { total: a.amountKobo, currency: 'NGN' },
          refundWay: a.bank ? 'BankAccount' : 'Original',
          ...(a.bank ? { receiver: a.bank } : {}),
          callbackUrl: config.callbackUrl,
        },
        'signature',
      );
    },

    queryRefund(reference: string) {
      return call<{ orderStatus: OpayStatus }>('payment/refund/query', { reference, country: 'NG' }, 'signature');
    },
  };
}

export type OpayClient = ReturnType<typeof createOpayClient>;
