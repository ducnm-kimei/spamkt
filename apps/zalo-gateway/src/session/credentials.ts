// DEVELOPMENT-ONLY store of Zalo session credentials (cookie + imei + user agent = the account).
// Production never writes them to a file: S2 stores them encrypted in the DB (`session_enc`,
// AES-256-GCM via the KeyProvider, invariant 7); do not reuse this for that. One JSON file per
// account on the `zalodata` volume, <dataDir>/sessions (0700)/<channelAccountId>.json (0600 from
// creation): named by a validated UUID, written atomically (exclusive temp file + rename), read
// without following symlinks, bound to its tenant. Errors never carry the file's contents.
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
const fileSchema = scopeSchema.extend({ version: z.literal(1), credentials: credentialsSchema });

type Code = 'CREDENTIALS_SCOPE_INVALID' | 'CREDENTIALS_INVALID' | 'CREDENTIALS_SCOPE_MISMATCH';

export class CredentialStoreError extends Error {
  override readonly name = 'CredentialStoreError';

  /** `cause`: a filesystem error (its code, e.g. ELOOP, is what the logger keeps). */
  constructor(
    readonly code: Code | 'CREDENTIALS_IO',
    cause?: unknown,
  ) {
    super(`Zalo session credentials: ${code}`, { cause });
  }
}

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export class DevCredentialStore {
  readonly #dir: string;

  constructor(dataDir: string) {
    this.#dir = join(dataDir, 'sessions');
  }

  #resolve(scope: unknown): { scope: CredentialScope; path: string } {
    const parsed = scopeSchema.safeParse(scope);
    if (!parsed.success) throw new CredentialStoreError('CREDENTIALS_SCOPE_INVALID');
    return { scope: parsed.data, path: join(this.#dir, `${parsed.data.channelAccountId}.json`) };
  }

  /** The saved credentials of `scope`, or null (QR login follows). */
  async load(scope: CredentialScope): Promise<ZaloCredentials | null> {
    const { scope: valid, path } = this.#resolve(scope);
    let text: string;
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await file.chmod(FILE_MODE); // a hand-copied file is tightened before use
        text = await file.readFile('utf8');
      } finally {
        await file.close();
      }
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') return null;
      throw new CredentialStoreError('CREDENTIALS_IO', err);
    }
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
    } catch (err) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw new CredentialStoreError('CREDENTIALS_IO', err);
    }
  }
}
