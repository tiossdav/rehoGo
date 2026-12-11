import { loadConfig } from './config.ts';
import { connect, disconnect } from './db.ts';
import { ensureSchema } from './schema.ts';

const config = loadConfig();
const d = await connect(config.mongoUri, config.mongoDb);
try {
  await ensureSchema(d.db);
  console.log(`Database "${config.mongoDb}" is ready`);
} finally {
  await disconnect(d);
}
