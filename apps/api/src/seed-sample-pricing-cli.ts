/* Development only: loads the ILLUSTRATIVE courier prices based on the design brief. Not business policy. */
import { naira } from '@logistics/domain';
import { loadConfig } from './config.ts';
import { getPricing, setPricing } from './courier/service.ts';
import { connect, disconnect } from './db.ts';
import { getRiderShareBps, setRiderShareBps } from './partner/settings.ts';
import { getShoppingSettings, setShoppingSettings } from './shopping/settings.ts';
import { ensureSchema } from './schema.ts';

if (process.env.NODE_ENV === 'production') throw new Error('Sample prices must never be loaded in production.');
const config = loadConfig();
const d = await connect(config.mongoUri, config.mongoDb);
try {
  await ensureSchema(d.db);
  if ((await getRiderShareBps(d)) === null) {
    await setRiderShareBps(d, 7000, { id: null, role: 'command_line' });
    console.log('Loaded ILLUSTRATIVE rider share: 70% of the delivery fee.');
  }
  if (!(await getShoppingSettings(d))) {
    await setShoppingSettings(d, {
      bufferBps: 1000, serviceFeeKobo: naira(1800), deliveryFeeKobo: naira(1500), shopperShareBps: 7000,
      priceList: [{ id: 'rice-5kg', name: 'Rice', unit: '5 kg bag', priceKobo: naira(9500) }],
    }, { id: null, role: 'command_line' });
    console.log('Loaded ILLUSTRATIVE shopping settings.');
  }
  if (await getPricing(d)) {
    console.log('Courier pricing is already set. Nothing changed.');
  } else {
    await setPricing(
      d,
      {
        distanceBands: [
          { upToKm: 5, feeKobo: naira(1200) },
          { upToKm: 10, feeKobo: naira(1900) },
          { upToKm: 20, feeKobo: naira(2600) },
          { upToKm: null, feeKobo: naira(3500) },
        ],
        parcelMultiplierBps: { small: 8000, medium: 10000, large: 13000, xlarge: 16000 },
        bookingFeeKobo: naira(200),
      },
      { id: null, role: 'command_line' },
    );
    console.log('Loaded ILLUSTRATIVE sample courier prices.');
  }
} finally {
  await disconnect(d);
}
