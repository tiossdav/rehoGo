import type { OpayConfig } from './payments/opay.ts';

export interface Config {
  /** Undefined until OPay keys are set; the server still runs without them. */
  opay: OpayConfig | undefined;
  mongoUri: string;
  /** Used to hash sign-in codes. Keep secret. */
  authSecret: string;
  mongoDb: string;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mongoUri = env.MONGODB_URI;
  if (!mongoUri) throw new Error('MONGODB_URI is not set. Copy .env.example to .env.');
  const port = Number(env.PORT ?? 4000);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`PORT is not valid: ${env.PORT}`);
  const authSecret = env.AUTH_SECRET ?? '';
  if (authSecret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters. See .env.example.');
  return { authSecret, mongoUri, mongoDb: env.MONGODB_DB ?? 'logistics', port, opay: loadOpayConfig(env) };
}

function loadOpayConfig(env: NodeJS.ProcessEnv): OpayConfig | undefined {
  const { OPAY_MERCHANT_ID: merchantId, OPAY_PUBLIC_KEY: publicKey, OPAY_SECRET_KEY: secretKey } = env;
  if (!merchantId && !publicKey && !secretKey) return undefined;
  const { OPAY_RETURN_URL: returnUrl, OPAY_CALLBACK_URL: callbackUrl } = env;
  if (!merchantId || !publicKey || !secretKey || !returnUrl || !callbackUrl) {
    throw new Error('OPay is partly configured. Set all OPAY_ values in .env, or none.');
  }
  // Sandbox unless a live URL is given on purpose.
  const baseUrl = env.OPAY_BASE_URL || 'https://testapi.opaycheckout.com';
  return { merchantId, publicKey, secretKey, baseUrl, returnUrl, callbackUrl };
}
