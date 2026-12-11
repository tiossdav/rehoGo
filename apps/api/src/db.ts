import { type ClientSession, type Db, MongoClient, MongoServerError } from 'mongodb';

export interface Database {
  client: MongoClient;
  db: Db;
}

/** What money code works inside: the database plus the open transaction. */
export interface Tx {
  db: Db;
  session: ClientSession;
}

export async function connect(uri: string, dbName: string): Promise<Database> {
  const client = new MongoClient(uri, { retryWrites: true });
  await client.connect();
  return { client, db: client.db(dbName) };
}

export async function disconnect(d: Database): Promise<void> {
  await d.client.close();
}

/** The transaction's view is older than a record it needs. Running it again fixes that. */
export class StaleSnapshotError extends Error {}

function isDuplicateKey(err: unknown): boolean {
  return err instanceof MongoServerError && err.code === 11000;
}

/**
 * Runs `fn` in one transaction (requires a replica set). Commits on success, rolls back on any error.
 * The driver re-runs `fn` after transient errors such as write conflicts, so `fn` must only touch the
 * database. A duplicate-key error or an out-of-date view gets a clean retry: a retried idempotent
 * journal then finds the earlier one, and newly created accounts become visible.
 */
export async function withTransaction<T>(d: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const session = d.client.startSession();
    try {
      return (await session.withTransaction(() => fn({ db: d.db, session }), {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      })) as T;
    } catch (err) {
      if ((isDuplicateKey(err) || err instanceof StaleSnapshotError) && attempt < 5) continue;
      throw err;
    } finally {
      await session.endSession();
    }
  }
}
