/*
 * Checks your OPay SANDBOX keys.
 *   pnpm --filter @logistics/api opay:check               creates a ₦100 test checkout
 *   pnpm --filter @logistics/api opay:check transfer      asks for a test transfer account
 *   pnpm --filter @logistics/api opay:check <reference>   asks OPay for its status
 */
import { loadConfig } from './config.ts';
import { connect, disconnect } from './db.ts';
import { createOpayClient } from './payments/opay.ts';
import { startBankTransfer, startPayment, syncPayment } from './payments/service.ts';
import { ensureSchema } from './schema.ts';

const config = loadConfig();
if (!config.opay) throw new Error('Add the OPAY_ keys to apps/api/.env first.');
if (!config.opay.baseUrl.includes('testapi')) throw new Error('This check only runs against the sandbox.');

const opay = createOpayClient(config.opay);
// A separate database, so test money never appears in the app's ledger.
const d = await connect(config.mongoUri, 'logistics_sandbox');
try {
  await ensureSchema(d.db);
  const reference = process.argv[2];
  if (reference === 'transfer') {
    // OPay's testing page says a ₦23 sandbox transfer always succeeds.
    const p = await startBankTransfer(d, opay, { userId: 'sandbox-user', amountKobo: 2300, purpose: 'top_up' });
    console.log(`Reference: ${p.reference}\nBank: ${p.transfer.bankName}\nAccount: ${p.transfer.accountNumber}`);
  } else if (reference) {
    const payment = await syncPayment(d, opay, reference);
    console.log(payment ? `Status: ${payment.status}` : 'Unknown reference');
  } else {
    const p = await startPayment(d, opay, { userId: 'sandbox-user', amountKobo: 10000, purpose: 'top_up' });
    console.log(`Reference: ${p.reference}\nOpen and pay with OPay test details: ${p.cashierUrl}`);
  }
} finally {
  await disconnect(d);
}
