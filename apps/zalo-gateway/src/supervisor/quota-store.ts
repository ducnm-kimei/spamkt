// DEVELOPMENT-ONLY persisted send quota per Zalo account (production: DB, S2; invariant 6):
// quota/ (0700) under ZALO_DATA_DIR holds, per account, <channelAccountId>.json (0600: version,
// tenantId, channelAccountId, quota snapshot, terminal marker) and <channelAccountId>.init, a marker
// made durable BEFORE the first state file. One file per account: a corrupt or unsafe file blocks
// only its own account, and each replacement (temp + fsync + rename + directory fsync) touches only
// it. Fail closed: a state missing after the marker, corrupt, unsafe, bound to another tenant or
// unreadable is never read as "no quota yet" (that would reset a live quota); load() reports a
// stable code and the supervisor blocks the account (recovery is manual: remove both files of the
// account once a day has passed since its last call). Operations on one account are serialized;
// errors carry codes only, never quota contents.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type QuotaKind,
  quotaKindSchema,
  quotaLists,
  type QuotaSnapshot,
  quotaSnapshotSchema,
  type SendLimits,
  withReservation,
} from '../channel/send-limits.js';
import { scopeId } from '../config.js';

const scopeSchema = z.strictObject({ tenantId: scopeId, channelAccountId: scopeId });
// A GatewayAccount from the config (kind 'zalo_personal') is an account too.
const argSchema = scopeSchema.extend({ kind: z.literal('zalo_personal').optional() });
export type QuotaAccount = z.input<typeof argSchema>;

/** Why an account must not be restarted automatically, even after a supervisor restart. */
export const terminalReasonSchema = z.enum(['taken_over', 'qr_declined', 'blocked']);
export type TerminalReason = z.infer<typeof terminalReasonSchema>;
const terminalSchema = z.strictObject({ reason: terminalReasonSchema, at: z.int().nonnegative() });
export type TerminalMarker = z.infer<typeof terminalSchema>;

// The quota is parsed on its own (strict, as in the start message): a bad one has its own code.
const fileSchema = scopeSchema.extend({
  version: z.literal(1),
  quota: z.unknown(),
  terminal: terminalSchema.nullable(),
});

export type QuotaStoreCode =
  | 'QUOTA_SCOPE_INVALID'
  | 'QUOTA_REQUEST_INVALID'
  | 'QUOTA_ACCOUNT_TERMINAL'
  | 'QUOTA_STATE_MISSING'
  | 'QUOTA_STATE_CORRUPT'
  | 'QUOTA_STATE_SCOPE_MISMATCH'
  | 'QUOTA_SNAPSHOT_MALFORMED'
  | 'QUOTA_STATE_UNSAFE'
  | 'QUOTA_STATE_IO';

export class QuotaStoreError extends Error {
  override readonly name = 'QuotaStoreError';
  readonly code: QuotaStoreCode;

  /** `cause`: a filesystem error (its code, e.g. ELOOP, is what the logger keeps). */
  constructor(code: QuotaStoreCode, cause?: unknown) {
    super(`Zalo account quota: ${code}`, { cause });
    this.code = code;
  }
}

/**
 * An account's stored state: its snapshot for the `start` message (null: never initialized) and
 * its terminal marker (non-null: never restart it automatically), or the code that blocks it.
 */
export type QuotaState =
  | { ok: true; snapshot: QuotaSnapshot | null; terminal: TerminalMarker | null }
  | { ok: false; code: QuotaStoreCode };

/** The `quota_ack` outcome. `unavailable`: not recorded, the call must not start. */
export type ReserveResult =
  { outcome: 'recorded' } | { outcome: 'unavailable'; code: QuotaStoreCode };

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** Three lists of at most MAX_RESTORED_STARTS epoch-ms integers fit well below this. */
const MAX_BYTES = 64 * 1024;
// O_NONBLOCK: a FIFO opens at once and then fails the regular-file check instead of hanging.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const UNSAFE = new Set(['ELOOP', 'EISDIR', 'ENXIO', 'ENOTDIR']);
const errCode = (err: unknown) => (err as { code?: unknown } | null)?.code;
const asStoreError = (err: unknown) =>
  err instanceof QuotaStoreError
    ? err
    : new QuotaStoreError(
        UNSAFE.has(errCode(err) as string) ? 'QUOTA_STATE_UNSAFE' : 'QUOTA_STATE_IO',
        err,
      );
const blocked = (code: QuotaStoreCode): QuotaState => ({ ok: false, code });

/** The file's text, or null when there is none; only a small, regular, owner-only file. */
async function readSafely(path: string): Promise<string | null> {
  let file;
  try {
    file = await open(path, READ_FLAGS);
  } catch (err) {
    if (errCode(err) === 'ENOENT') return null;
    throw asStoreError(err);
  }
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > MAX_BYTES || (st.mode & 0o077) !== 0) {
      throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
    }
    const bytes = await file.readFile();
    if (bytes.length > MAX_BYTES) throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
    return bytes.toString('utf8');
  } catch (err) {
    throw asStoreError(err);
  } finally {
    await file.close();
  }
}

export class DevQuotaStore {
  readonly #dir: string;
  readonly #limits: SendLimits;
  readonly #wallNow: () => number;
  /** Per account: the tail of its serialized operations (never rejects). */
  readonly #tails = new Map<string, Promise<void>>();

  /** `limits`: the resolved limits the children run with; `wallNow`: epoch ms. */
  constructor(dataDir: string, limits: SendLimits, wallNow: () => number = Date.now) {
    this.#dir = join(dataDir, 'quota');
    this.#limits = limits;
    this.#wallNow = wallNow;
  }

  /** The state to start the account with. Rejects only for an invalid account (a bug). */
  async load(account: QuotaAccount): Promise<QuotaState> {
    const scope = this.#scope(account);
    return await this.#serial(scope, () => this.#readOrBlock(scope));
  }

  /**
   * Records a provider call of `kind` at `at` (the supervisor's reservationTime(), epoch ms; never
   * earlier than this store's clock, so a stale `at` is never pruned away) and answers `recorded`
   * only once it is durable. Never rejects: anything else (invalid request, blocked or terminal
   * account, IO) is `unavailable` with its code, and at worst the reservation was stored anyway
   * (an over-count, never an under-count).
   */
  async reserve(account: QuotaAccount, kind: QuotaKind, at: number): Promise<ReserveResult> {
    let scope: QuotaAccount;
    try {
      scope = this.#scope(account);
    } catch (err) {
      return { outcome: 'unavailable', code: asStoreError(err).code };
    }
    return await this.#serial(scope, async (): Promise<ReserveResult> => {
      try {
        const wall = this.#wallNow();
        const valid =
          quotaKindSchema.safeParse(kind).success && Number.isSafeInteger(at) && at >= 0;
        if (!valid || !Number.isSafeInteger(wall)) {
          throw new QuotaStoreError('QUOTA_REQUEST_INVALID');
        }
        const state = await this.#read(scope);
        if (!state.ok) return { outcome: 'unavailable', code: state.code };
        if (state.terminal) throw new QuotaStoreError('QUOTA_ACCOUNT_TERMINAL');
        const lists = quotaLists(kind);
        const quota = withReservation(
          this.#limits,
          state.snapshot,
          lists,
          Math.max(at, wall),
          wall,
        );
        await this.#write(scope, quota, null);
        return { outcome: 'recorded' };
      } catch (err) {
        return { outcome: 'unavailable', code: asStoreError(err).code };
      }
    });
  }

  /** Durably marks the account terminal, keeping its quota; rejects with the code if it cannot. */
  async markTerminal(account: QuotaAccount, reason: TerminalReason): Promise<void> {
    const marker = terminalSchema.safeParse({ reason, at: this.#wallNow() });
    if (!marker.success) throw new QuotaStoreError('QUOTA_REQUEST_INVALID');
    await this.#update(account, marker.data);
  }

  /** The owner restored the session (QR scanned again): automatic restarts are allowed again. */
  async clearTerminal(account: QuotaAccount): Promise<void> {
    await this.#update(account, null);
  }

  async #update(account: QuotaAccount, terminal: TerminalMarker | null): Promise<void> {
    const scope = this.#scope(account);
    await this.#serial(scope, async () => {
      const state = await this.#readOrBlock(scope);
      // A blocked account stays blocked: its quota is unknown, so it is never rewritten.
      if (!state.ok) throw new QuotaStoreError(state.code);
      if (state.terminal === null && terminal === null) return;
      const quota = state.snapshot ?? { sends: [], bulk: [], lookups: [] };
      try {
        await this.#write(scope, quota, terminal);
      } catch (err) {
        throw asStoreError(err);
      }
    });
  }

  #scope(account: unknown): QuotaAccount {
    const parsed = argSchema.safeParse(account);
    if (!parsed.success) throw new QuotaStoreError('QUOTA_SCOPE_INVALID');
    return { tenantId: parsed.data.tenantId, channelAccountId: parsed.data.channelAccountId };
  }

  #paths(scope: QuotaAccount) {
    const id = scope.channelAccountId;
    return { state: join(this.#dir, `${id}.json`), marker: join(this.#dir, `${id}.init`) };
  }

  /** Runs `fn` after every earlier operation on the same account; other accounts never wait. */
  #serial<T>(scope: QuotaAccount, fn: () => Promise<T>): Promise<T> {
    const key = scope.channelAccountId;
    const run = (this.#tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return run;
  }

  #readOrBlock(scope: QuotaAccount): Promise<QuotaState> {
    return this.#read(scope).catch((err: unknown) => blocked(asStoreError(err).code));
  }

  async #read(scope: QuotaAccount): Promise<QuotaState> {
    const paths = this.#paths(scope);
    // No quota/ at all: nothing was ever stored for any account.
    const text = (await this.#dirExists()) ? await readSafely(paths.state) : null;
    if (text === null) {
      // No state: never initialized, unless the marker says one was written.
      return (await this.#exists(paths.marker))
        ? blocked('QUOTA_STATE_MISSING')
        : { ok: true, snapshot: null, terminal: null };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return blocked('QUOTA_STATE_CORRUPT'); // the parse error quotes the file
    }
    const file = fileSchema.safeParse(raw);
    if (!file.success) return blocked('QUOTA_STATE_CORRUPT');
    const { tenantId, channelAccountId, quota, terminal } = file.data;
    if (tenantId !== scope.tenantId || channelAccountId !== scope.channelAccountId) {
      return blocked('QUOTA_STATE_SCOPE_MISMATCH');
    }
    const snapshot = quotaSnapshotSchema.safeParse(quota);
    if (!snapshot.success) return blocked('QUOTA_SNAPSHOT_MALFORMED');
    return { ok: true, snapshot: snapshot.data, terminal };
  }

  /** Whether quota/ exists; as in credentials.ts it must be a real directory, never a symlink. */
  async #dirExists(): Promise<boolean> {
    if (!(await this.#exists(this.#dir))) return false;
    if (!(await lstat(this.#dir)).isDirectory()) throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
    return true;
  }

  /** Any entry at `path`, even an unsafe one, counts (fail closed); only ENOENT is none. */
  async #exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (err) {
      if (errCode(err) === 'ENOENT') return false;
      throw asStoreError(err);
    }
  }

  async #write(scope: QuotaAccount, quota: QuotaSnapshot, terminal: TerminalMarker | null) {
    const paths = this.#paths(scope);
    await mkdir(this.#dir, { recursive: true, mode: DIR_MODE });
    if (!(await this.#dirExists())) throw new QuotaStoreError('QUOTA_STATE_IO');
    // The marker is durable before the first state file, so losing that file never reads "fresh".
    if (!(await this.#exists(paths.marker))) await this.#replace(paths.marker, scope);
    await this.#replace(paths.state, { version: 1, ...scope, quota, terminal });
  }

  /** Atomic, durable replacement: the old file or the new one, never a partial one. */
  async #replace(path: string, body: object): Promise<void> {
    const temp = join(this.#dir, `.${randomUUID()}.tmp`);
    try {
      // 'wx' (O_EXCL) never follows or reuses a path; the mode applies at creation; flush = fsync.
      await writeFile(temp, JSON.stringify(body), { flag: 'wx', mode: FILE_MODE, flush: true });
      await rename(temp, path);
    } catch (err) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
    // Not best effort (unlike credentials.ts): `recorded` promises the rename survives a crash.
    const dir = await open(this.#dir, 'r');
    await dir.sync().finally(() => dir.close());
  }
}
