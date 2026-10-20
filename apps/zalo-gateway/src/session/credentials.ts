// DEVELOPMENT-ONLY Zalo credential files (production: encrypted in the DB, S2, invariant 7):
// sessions (0700)/<channelAccountId>.json (0600), written atomically and durably, read only as a
// small, regular, owner-only, non-symlink file bound to its tenant; errors never carry contents.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/** zca-js login credentials, opaque outside the session child. */
export const credentialsSchema = z.strictObject({
  imei: z.string().min(1).max(512),
  userAgent: z.string().min(1).max(1024),
  cookie: z.union([z.array(z.json()), z.record(z.string(), z.json())]),
  language: z.string().max(16).optional(),
});
export type ZaloCredentials = z.infer<typeof credentialsSchema>;

const scopeSchema = z.strictObject({ tenantId: z.uuid(), channelAccountId: z.uuid() });
export type CredentialScope = z.infer<typeof scopeSchema>;
// A GatewayAccount from the config (kind 'zalo_personal') is a scope too.
const argSchema = scopeSchema.extend({ kind: z.literal('zalo_personal').optional() });
const fileSchema = scopeSchema.extend({ version: z.literal(1), credentials: credentialsSchema });

type Code = 'CREDENTIALS_SCOPE_INVALID' | 'CREDENTIALS_INVALID' | 'CREDENTIALS_SCOPE_MISMATCH';

export class CredentialStoreError extends Error {
  override readonly name = 'CredentialStoreError';

  /** `cause`: a filesystem error (its code, e.g. ELOOP, is what the logger keeps). */
  constructor(
    readonly code: Code | 'CREDENTIALS_IO' | 'CREDENTIALS_FILE_UNSAFE',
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
    let text: string | null = null;
    try {
      const file = await open(path, READ_FLAGS);
      try {
        const st = await file.stat();
        if (st.isFile() && st.size <= MAX_BYTES && (st.mode & 0o077) === 0) {
          const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(MAX_BYTES + 1) });
          if (bytesRead <= MAX_BYTES) text = buffer.toString('utf8', 0, bytesRead);
        }
      } finally {
        await file.close();
      }
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') return null;
      throw new CredentialStoreError('CREDENTIALS_IO', err);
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
    const temp = join(this.#dir, `.${valid.channelAccountId}.${randomUUID()}.tmp`);
    try {
      await mkdir(this.#dir, { recursive: true, mode: DIR_MODE });
      await chmod(this.#dir, DIR_MODE);
      // 'wx' (O_EXCL) never follows or reuses a path; the mode applies at creation; flush = fsync.
      await writeFile(temp, body, { flag: 'wx', mode: FILE_MODE, flush: true });
      await rename(temp, path);
      const dir = await open(this.#dir, 'r'); // the rename is durable once the directory is synced
      await dir.sync().finally(() => dir.close());
    } catch (err) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw new CredentialStoreError('CREDENTIALS_IO', err);
    }
  }
}
