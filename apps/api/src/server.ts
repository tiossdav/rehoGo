import { createApp } from './app.ts';
import { consoleSms } from './auth/sms.ts';
import { loadConfig } from './config.ts';
import { connect, disconnect } from './db.ts';
import { dispatch } from './partner/dispatch.ts';
import { createOpayClient } from './payments/opay.ts';
import { ensureSchema } from './schema.ts';

// Codes printed to a terminal are fine on a laptop and unacceptable on a real server.
if (process.env.NODE_ENV === 'production') throw new Error('Add a real SMS provider and map distance service before running in production.');

const config = loadConfig();
const d = await connect(config.mongoUri, config.mongoDb);
await ensureSchema(d.db);

const server = createApp(d, {
  authSecret: config.authSecret,
  sendSms: consoleSms,
  opay: config.opay && createOpayClient(config.opay),
}).listen(config.port, () => {
  console.log(`API listening on http://localhost:${config.port}`);
});

// Offer waiting jobs to riders. A running pass is never overlapped.
let dispatching = false;
const timer = setInterval(async () => {
  if (dispatching) return;
  dispatching = true;
  try {
    await dispatch(d);
  } catch (err) {
    console.error('Dispatch failed', err);
  } finally {
    dispatching = false;
  }
}, 2000);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(timer);
    server.close(() => void disconnect(d).then(() => process.exit(0)));
  });
}
