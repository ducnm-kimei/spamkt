// DEVELOPMENT-ONLY Zalo credential files (production: encrypted in the DB, S2, invariant 7):
// sessions (0700)/<channelAccountId>.enc (0600), AES-256-GCM sealed for their account under the
// ZALO_CREDENTIALS_KEY_FILE key (credential-key.ts; none configured: load() finds nothing, save()
// refuses), written atomically and durably, read only as a small, regular, owner-only, non-symlink
// file bound to its tenant; errors never carry contents. A legacy plaintext <id>.json (from before
// encryption) is never read: load() deletes it even without a key, and save() deletes it.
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
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { externalIdSchema } from '@spamkt/shared';
import { scopeId } from '../config.js';
import {
  type CredentialKeyProvider,
  CredentialKeyError,
  type CredentialKeyCode,
  openCredentials,
  sealCredentials,
} from './credential-key.js';
import { credentialsSchema, type ZaloCredentials } from './credentials-schema.js';

/** Re-exported for callers of the store; the schema itself lives in credentials-schema.ts. */
export type { ZaloCredentials };

const scopeSchema = z.strictObject({ tenantId: scopeId, channelAccountId: scopeId });
export type CredentialScope = z.input<typeof scopeSchema>;
// A GatewayAccount from the config (kind 'zalo_personal') is a scope too.
const argSchema = scopeSchema.extend({ kind: z.literal('zalo_personal').optional() });
const fileSchema = scopeSchema.extend({
  version: z.literal(1),
  credentials: credentialsSchema,
  selfUid: externalIdSchema.optional(),
});

type Code = 'CREDENTIALS_SCOPE_INVALID' | 'CREDENTIALS_INVALID' | 'CREDENTIALS_SCOPE_MISMATCH';

export class CredentialStoreError extends Error {
  override readonly name = 'CredentialStoreError';

  /** `cause`: a filesystem error (its code, e.g. ELOOP, is what the logger keeps). */
  constructor(
    readonly code:
      | Code
      | CredentialKeyCode
      | 'CREDENTIALS_ACCOUNT_MISMATCH'
      | 'CREDENTIALS_DECRYPT_FAILED'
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

/**
 * Reads to EOF (a read may return less than asked) into a buffer sized from fstat; only a file
 * that grew since is read again, once, into a `max + 1` buffer. Null if it holds more than `max`.
 */
async function readAtMost(file: FileHandle, size: number, max: number): Promise<Buffer | null> {
  const read = async (length: number) => {
    const buffer = Buffer.alloc(length);
    for (let total = 0; ;) {
      const { bytesRead } = await file.read(buffer, total, length - total, total);
      if (bytesRead === 0) return buffer.subarray(0, total);
      total += bytesRead;
      if (total === length) return null; // filled: more may follow
    }
  };
  const first = Math.min(size, max) + 1;
  return (await read(first)) ?? (first > max ? null : await read(max + 1));
}

/** The file's bytes, or null when there is none; only a small, regular, owner-only file. */
async function readSafely(path: string): Promise<Buffer | null> {
  let bytes: Buffer | null = null;
  try {
    const file = await open(path, READ_FLAGS);
    try {
      const st = await file.stat();
      if (st.isFile() && st.size <= MAX_BYTES && (st.mode & 0o077) === 0) {
        bytes = await readAtMost(file, st.size, MAX_BYTES);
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
  if (bytes === null) throw new CredentialStoreError('CREDENTIALS_FILE_UNSAFE');
  return bytes;
}

/**
 * The credentials in a decrypted file of `scope`. The plaintext Buffer is zeroed; the JSON string
 * and parsed objects made from it cannot be, and stay on the heap until garbage-collected.
 */
function parseFile(plaintext: Buffer, scope: CredentialScope): z.infer<typeof fileSchema> {
  let saved;
  try {
    saved = fileSchema.safeParse(JSON.parse(plaintext.toString('utf8')));
  } catch {
    throw new CredentialStoreError('CREDENTIALS_INVALID'); // the parse error quotes the file
  } finally {
    plaintext.fill(0);
  }
  if (!saved.success) throw new CredentialStoreError('CREDENTIALS_INVALID');
  const { tenantId, channelAccountId } = saved.data;
  if (tenantId !== scope.tenantId || channelAccountId !== scope.channelAccountId) {
    throw new CredentialStoreError('CREDENTIALS_SCOPE_MISMATCH');
  }
  return saved.data;
}

/** Deletes a legacy plaintext credential file (unlink: a symlink itself, never its target). */
async function removeLegacy(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if (errCode(err) !== 'ENOENT') throw new CredentialStoreError('CREDENTIALS_IO', err);
  }
}

export class DevCredentialStore {
  readonly #dir: string;
  readonly #keys: CredentialKeyProvider;
  readonly #identities = new Map<string, string>();
  #saving = Promise.resolve();

  constructor(dataDir: string, keys: CredentialKeyProvider) {
    this.#dir = join(dataDir, 'sessions');
    this.#keys = keys;
  }

  /** A copy of the key, which the caller zeroes; none → the store neither saves nor reads. */
  #key(): Buffer {
    try {
      return this.#keys.key();
    } catch (err) {
      const code = err instanceof CredentialKeyError ? err.code : 'CREDENTIALS_KEY_INVALID';
      throw new CredentialStoreError(code);
    }
  }

  #resolve(scope: unknown): { scope: CredentialScope; path: string; legacy: string } {
    const parsed = argSchema.safeParse(scope);
    if (!parsed.success) throw new CredentialStoreError('CREDENTIALS_SCOPE_INVALID');
    const { tenantId, channelAccountId } = parsed.data;
    const path = join(this.#dir, `${channelAccountId}.enc`);
    const legacy = join(this.#dir, `${channelAccountId}.json`);
    return { scope: { tenantId, channelAccountId }, path, legacy };
  }

  /**
   * The saved credentials of `scope`, or null (QR login follows): none saved, or no key configured.
   * A configured key that is missing, invalid or unreadable throws its code. A legacy plaintext
   * <id>.json is deleted first, with or without a key; a missing sessions/ is never created.
   */
  async load(scope: CredentialScope): Promise<ZaloCredentials | null> {
    const { scope: valid, path, legacy } = this.#resolve(scope);
    const dirExists = await this.#dirExists();
    if (dirExists) await removeLegacy(legacy);
    if (!this.#keys.configured) return null;
    const key = this.#key();
    try {
      if (!dirExists) return null;
      const sealed = await readSafely(path);
      if (sealed === null) return null;
      const plaintext = openCredentials(key, valid, sealed);
      if (plaintext === null) throw new CredentialStoreError('CREDENTIALS_DECRYPT_FAILED');
      const saved = parseFile(plaintext, valid);
      if (saved.selfUid)
        this.#identities.set(`${valid.tenantId}:${valid.channelAccountId}`, saved.selfUid);
      return saved.credentials;
    } finally {
      key.fill(0);
    }
  }

  selfUid(scope: CredentialScope): string | null {
    const { scope: s } = this.#resolve(scope);
    return this.#identities.get(`${s.tenantId}:${s.channelAccountId}`) ?? null;
  }
  async clear(scope: CredentialScope): Promise<void> {
    const { path, legacy } = this.#resolve(scope);
    if (!(await this.#dirExists())) return;
    await removeLegacy(path);
    await removeLegacy(legacy);
  }
  /** Atomically replaces the credentials of `scope`; without a key, refuses and writes nothing. */
  async save(
    scope: CredentialScope,
    credentials: ZaloCredentials,
    identity?: { selfUid: string; displayName: string | null },
  ): Promise<void> {
    const next = this.#saving.then(() => this.#save(scope, credentials, identity));
    this.#saving = next.catch(() => undefined);
    return next;
  }
  async #save(
    scope: CredentialScope,
    credentials: ZaloCredentials,
    identity?: { selfUid: string; displayName: string | null },
  ): Promise<void> {
    const { scope: valid, path, legacy } = this.#resolve(scope);
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) throw new CredentialStoreError('CREDENTIALS_INVALID');
    if (identity && !externalIdSchema.safeParse(identity.selfUid).success)
      throw new CredentialStoreError('CREDENTIALS_INVALID');
    await this.load(valid); // verify the sealed identity even in a freshly constructed store
    const selfUid = this.selfUid(valid);
    if (selfUid && identity && selfUid !== identity.selfUid)
      throw new CredentialStoreError('CREDENTIALS_ACCOUNT_MISMATCH');
    const key = this.#key();
    const body = Buffer.from(
      JSON.stringify({
        version: 1,
        ...valid,
        credentials: parsed.data,
        selfUid: selfUid ?? identity?.selfUid,
      }),
    );
    let sealed: Buffer;
    // Only these Buffers are zeroed; the JSON string and `credentials` stay on the heap until GC.
    try {
      sealed = sealCredentials(key, valid, body);
    } finally {
      key.fill(0);
      body.fill(0);
    }
    // What load() would refuse is never written: it would cost a QR login after every restart.
    if (sealed.length > MAX_BYTES) throw new CredentialStoreError('CREDENTIALS_TOO_LARGE');
    const temp = join(this.#dir, `.${valid.channelAccountId}.${randomUUID()}.tmp`);
    await this.#ensureDir();
    await removeLegacy(legacy);
    try {
      // 'wx' (O_EXCL) never follows or reuses a path; the mode applies at creation; flush = fsync.
      await writeFile(temp, sealed, { flag: 'wx', mode: FILE_MODE, flush: true });
      await rename(temp, path);
      if (identity)
        this.#identities.set(`${valid.tenantId}:${valid.channelAccountId}`, identity.selfUid);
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
