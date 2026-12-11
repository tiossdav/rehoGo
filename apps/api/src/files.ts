import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from 'mongodb';
import { HttpError } from './http.ts';
import { col } from './schema.ts';

/*
 * Photos and identity documents, encrypted before they touch the disk.
 * Local disk is for development; production needs private object storage behind the same functions.
 */

export function createFileStore(db: () => Db, secret: string, dir: string) {
  const key = Buffer.from(hkdfSync('sha256', secret, 'logistics', 'file-encryption', 32));

  return {
    async save(ownerId: string, data: Buffer): Promise<string> {
      // Trust the bytes, not the Content-Type the client claims.
      const type = data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg'
        : data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'image/png' : null;
      if (!type) throw new HttpError(415, 'only_jpeg_or_png');
      const id = crypto.randomUUID();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, id), Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600 });
      await col(db()).files.insertOne({ _id: id, ownerId, type, createdAt: new Date() });
      return id;
    },

    /** The caller must already have checked that this person may see the file. */
    async read(id: string): Promise<{ type: string; data: Buffer }> {
      const row = await col(db()).files.findOne({ _id: id });
      if (!row) throw new HttpError(404, 'not_found');
      const raw = await readFile(join(dir, row._id));
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return { type: row.type, data: Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]) };
    },

    /** Stops someone attaching another person's upload to their own record. */
    async assertOwned(id: string, ownerId: string): Promise<void> {
      if (!(await col(db()).files.findOne({ _id: id, ownerId }))) throw new HttpError(400, 'unknown_file');
    },
  };
}

export type FileStore = ReturnType<typeof createFileStore>;
