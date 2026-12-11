import express from 'express';
import { type Distance, estimatedDistance } from './courier/distance.ts';
import { authRoutes } from './routes/auth.ts';
import { courierRoutes } from './routes/courier.ts';
import { partnerRoutes } from './routes/partner.ts';
import { shoppingRoutes } from './routes/shopping.ts';
import { walletRoutes } from './routes/wallet.ts';
import type { SendSms } from './auth/sms.ts';
import type { Database } from './db.ts';
import { createFileStore } from './files.ts';
import { HttpError } from './http.ts';
import { InsufficientFundsError } from './ledger/ledger.ts';
import { type OpayClient, verifyCallback } from './payments/opay.ts';
import { syncPayment } from './payments/service.ts';

export interface AppOptions {
  authSecret: string;
  sendSms: SendSms;
  opay?: OpayClient;
  now?: () => Date;
  distance?: Distance;
  fileDir?: string;
}

export function createApp(d: Database, { authSecret, sendSms, opay, now, distance = estimatedDistance, fileDir = '.data/uploads' }: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', async (_req, res) => {
    try {
      await d.db.command({ ping: 1 });
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'database_unavailable' });
    }
  });

  // OPay calls this. No login: the signature proves the sender, and the status is re-checked with OPay.
  // A non-2xx answer makes OPay retry, so errors must not be swallowed.
  app.post('/webhooks/opay', async (req, res) => {
    if (!opay) {
      res.status(503).json({ error: 'payments_not_configured' });
      return;
    }
    const payload = verifyCallback(req.body, opay.config.secretKey);
    if (!payload) {
      res.status(401).json({ error: 'bad_signature' });
      return;
    }
    await syncPayment(d, opay, payload.reference);
    res.json({ received: true });
  });

  const auth = { d, secret: authSecret, sendSms, now };
  app.use(authRoutes(auth));
  app.use(walletRoutes(auth, opay));
  const files = createFileStore(() => d.db, authSecret, fileDir);
  app.use(courierRoutes(auth, distance, files, opay));
  app.use(partnerRoutes(auth, files));
  app.use(shoppingRoutes(auth, files, opay));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // Never leak internals to a client.
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof InsufficientFundsError) {
      res.status(402).json({ error: 'insufficient_funds' });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    const status = (err as { status?: number }).status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: 'bad_request' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
