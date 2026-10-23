// The dev server's files under the gateway data dir (dev/server.ts), all 0600: durable atomic
// replacement as quota-store.ts does it, and the HMAC key of the stored send fingerprints (created
// once and kept, so fingerprints stored before a restart still compare; message text is never
// stored, and without the key a fingerprint cannot be tested against guessed texts).
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type * as fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type DevFs = Pick<typeof fsp, 'lstat' | 'open' | 'readFile' | 'rename' | 'rm' | 'writeFile'>;

/** The old file or the new one, never a partial one, and the rename survives a crash. A target
 * that exists and is not a regular file (a symlink, a directory) is refused, never replaced. */
export async function writeDurable(fs: DevFs, path: string, text: string): Promise<void> {
  const target = await fs.lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (target && !target.isFile()) throw new Error('DEV_STATE_NOT_A_FILE');
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    // 'wx' (O_EXCL) never follows or reuses a path; the mode applies at creation; flush = fsync.
    await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(temp, path);
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
  const dir = await fs.open(dirname(path), 'r');
  await dir.sync().finally(() => dir.close().catch(() => undefined)); // a sync error wins
}

/** The file's text, or null when it does not exist (any other error rejects). */
export const readOptional = (fs: DevFs, path: string): Promise<string | null> =>
  fs.readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });

/** The fingerprint key (64 hex), created on first use; null: the stored one is malformed. */
export async function fingerprintKey(fs: DevFs, path: string): Promise<string | null> {
  const stored = (await readOptional(fs, path))?.trim();
  if (stored !== undefined) return /^[0-9a-f]{64}$/.test(stored) ? stored : null;
  const key = randomBytes(32).toString('hex');
  await writeDurable(fs, path, key);
  return key;
}

export const fingerprint = (key: string, parts: readonly string[]) =>
  createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(parts)).digest('hex');
