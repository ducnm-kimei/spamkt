// DEVELOPMENT-ONLY Zalo credential files (production: encrypted in the DB, S2, invariant 7):
// sessions (0700)/<channelAccountId>.json (0600), written atomically and durably, read only as a
// small, regular, owner-only, non-symlink file bound to its tenant; errors never carry contents.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { scopeId } from '../config.js';

/** zca-js login credentials, opaque outside the session child. */
export const credentialsSchema = z.strictObject({
  imei: z.string().min(1).max(512),
  userAgent: z.string().min(1).max(1024),
  cookie: z.union([z.array(z.json()), z.record(z.string(), z.json())]),
  language: z.string().max(16).optional(),
});
export type ZaloCredentials = z.infer<typeof credentialsSchema>;

const scopeSchema = z.strictObject({ tenantId: scopeId, channelAccountId: scopeId });
export type CredentialScope = z.input<typeof scopeSchema>;
// A GatewayAccount from the config (kind 'zalo_personal') is a scope too.
const argSchema = scopeSchema.extend({ kind: z.literal('zalo_personal').optional() });
const fileSchema = scopeSchema.extend({ version: z.literal(1), credentials: credentialsSchema });

type Code = 'CREDENTIALS_SCOPE_INVALID' | 'CREDENTIALS_INVALID' | 'CREDENTIALS_SCOPE_MISMATCH';

export class CredentialStoreError extends Error {
  override readonly name = 'CredentialStoreError';

  /** `cause`: a filesystem error (its code, e.g. ELOOP, is what the logger keeps). */
  constructor(
    readonly code:
      | Code
      | 'CREDENTIALS_TOO_LARGE'
      | 'CREDENTIALS_IO'
      | 'CREDENTIALS_FILE_UNSAFE'
      | 'CREDENTIALS_DIR_UNUSABLE',
    cause?: unknown,
  ) {
    super(`Zalo session credentials: ${code}`, { cause });
  }
}

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_BYTES = 64 * 1024;
// O_NONBLOCK: a FIFO opens at once and then fails the regular-file check instead of hanging.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** open() of a symlink (O_NOFOLLOW), a directory or a device: the file is unsafe, not a transient IO. */
const UNSAFE_OPEN = new Set(['ELOOP', 'EISDIR', 'ENXIO']);
const errCode = (err: unknown) => (err as { code?: unknown } | null)?.code;

/** Reads to EOF (a read may return less than asked), stopping past `max` bytes; null if larger. */
async function readAtMost(file: FileHandle, size: number, max: number): Promise<string | null> {
  let buffer = Buffer.alloc(Math.min(size, max) + 1);
  let total = 0;
  for (;;) {
    if (total === buffer.length) {
      if (total > max) return null;
      const grown = Buffer.alloc(Math.min(total * 2, max + 1));
      buffer.copy(grown, 0, 0, total);
      buffer = grown;
    }
    const { bytesRead } = await file.read(buffer, total, buffer.length - total, null);
    if (bytesRead === 0) return buffer.toString('utf8', 0, total);
    total += bytesRead;
  }
}

export class DevCredentialStore {
  readonly #dir: string;

  constructor(dataDir: string) {
    this.#dir = join(dataDir, 'sessions');
  }

  #resolve(scope: unknown): { scope: CredentialScope; path: string } {
    const parsed = argSchema.safeParse(scope);
    if (!parsed.success) throw new CredentialStoreError('CREDENTIALS_SCOPE_INVALID');
    const { tenantId, channelAccountId } = parsed.data;
    const path = join(this.#dir, `${channelAccountId}.json`);
    return { scope: { tenantId, channelAccountId }, path };
  }

  /** The saved credentials of `scope`, or null (QR login follows). */
  async load(scope: CredentialScope): Promise<ZaloCredentials | null> {
    const { scope: valid, path } = this.#resolve(scope);
    if (!(await this.#dirExists())) return null;
    let text: string | null = null;
    try {
      const file = await open(path, READ_FLAGS);
      try {
        const st = await file.stat();
        if (st.isFile() && st.size <= MAX_BYTES && (st.mode & 0o077) === 0) {
          text = await readAtMost(file, st.size, MAX_BYTES);
        }
      } finally {
        await file.close();
      }
    } catch (err) {
      if (errCode(err) === 'ENOENT') return null;
      const unsafe = UNSAFE_OPEN.has(errCode(err) as string);
      throw new CredentialStoreError(unsafe ? 'CREDENTIALS_FILE_UNSAFE' : 'CREDENTIALS_IO', err);
    }
    // Not chmod-ed on read (root-owned or read-only mount): fix a hand-copied file with chmod 600.
    if (text === null) throw new CredentialStoreError('CREDENTIALS_FILE_UNSAFE');
    let saved;
    try {
      saved = fileSchema.safeParse(JSON.parse(text));
    } catch {
      throw new CredentialStoreError('CREDENTIALS_INVALID'); // the parse error quotes the file
    }
    if (!saved.success) throw new CredentialStoreError('CREDENTIALS_INVALID');
    const { tenantId, channelAccountId, credentials } = saved.data;
    if (tenantId !== valid.tenantId || channelAccountId !== valid.channelAccountId) {
      throw new CredentialStoreError('CREDENTIALS_SCOPE_MISMATCH');
    }
    return credentials;
  }

  /** Atomically replaces the credentials of `scope`. */
  async save(scope: CredentialScope, credentials: ZaloCredentials): Promise<void> {
    const { scope: valid, path } = this.#resolve(scope);
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) throw new CredentialStoreError('CREDENTIALS_INVALID');
    const body = JSON.stringify({ version: 1, ...valid, credentials: parsed.data });
    // What load() would refuse is never written: it would cost a QR login after every restart.
    if (Buffer.byteLength(body) > MAX_BYTES)
      throw new CredentialStoreError('CREDENTIALS_TOO_LARGE');
    const temp = join(this.#dir, `.${valid.channelAccountId}.${randomUUID()}.tmp`);
    await this.#ensureDir();
    try {
      // 'wx' (O_EXCL) never follows or reuses a path; the mode applies at creation; flush = fsync.
      await writeFile(temp, body, { flag: 'wx', mode: FILE_MODE, flush: true });
      await rename(temp, path);
    } catch (err) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw new CredentialStoreError('CREDENTIALS_IO', err);
    }
    // Saved: the file is already replaced, so a failed directory fsync (it only makes the rename
    // crash-durable) is not reported as a failed save.
    try {
      const dir = await open(this.#dir, 'r');
      await dir.sync().finally(() => dir.close());
    } catch {
      // best effort
    }
  }

  /** Whether sessions/ exists; as in save(), it must be a real directory, never a symlink. */
  async #dirExists(): Promise<boolean> {
    let st;
    try {
      st = await lstat(this.#dir);
    } catch (err) {
      if (errCode(err) === 'ENOENT') return false;
      throw new CredentialStoreError('CREDENTIALS_IO', err);
    }
    if (!st.isDirectory()) throw new CredentialStoreError('CREDENTIALS_DIR_UNUSABLE');
    return true;
  }

  /** Creates sessions/ as 0700 if missing; an existing one keeps its owner and mode (a mounted or
   * pre-created volume) but must be a real directory this process can write. */
  async #ensureDir(): Promise<void> {
    try {
      await mkdir(this.#dir, { recursive: true, mode: DIR_MODE });
      if (!(await lstat(this.#dir)).isDirectory()) throw new Error('not a directory');
      await access(this.#dir, constants.W_OK | constants.X_OK);
    } catch (err) {
      const unusable = errCode(err) !== 'EIO' && errCode(err) !== 'ENOSPC';
      throw new CredentialStoreError(unusable ? 'CREDENTIALS_DIR_UNUSABLE' : 'CREDENTIALS_IO', err);
    }
  }
}
