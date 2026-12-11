import { inject } from 'vitest';
import { connect, type Database } from './db.ts';
import { col, ensureSchema } from './schema.ts';

/** A connection to the throwaway test database, with the schema applied and every collection emptied. */
export async function freshTestDb(): Promise<Database> {
  const d = await connect(inject('mongoUri'), 'logistics_test');
  await ensureSchema(d.db);
  await resetTestData(d);
  return d;
}

export async function resetTestData(d: Database): Promise<void> {
  const c = col(d.db);
  await Promise.all([c.users, c.accounts, c.journals, c.settings, c.audit, c.payments, c.refunds, c.otps, c.sessions, c.jobs, c.quotes, c.partners, c.offers, c.files, c.shopping].map((x) => x.deleteMany({})));
}

let counter = 0;
export async function makeUser(d: Database, name = 'Test user'): Promise<string> {
  counter += 1;
  const _id = crypto.randomUUID();
  await col(d.db).users.insertOne({ _id, phone: `+234${8000000000 + counter}`, fullName: name, roles: ['customer'], blocked: false, createdAt: new Date() });
  return _id;
}
