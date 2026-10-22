// DEVELOPMENT-ONLY persisted send quota per Zalo account (production: DB, S2; invariant 6): quota/
// (0700) under ZALO_DATA_DIR holds per account <id>.json (0600: scope, quota snapshot, terminal
// marker) and <id>.init, made durable right AFTER the first state (a failed first write leaves the
// account "never initialized"; a state without its marker gets it on the next read). Replacements
// are temp + fsync + rename + directory fsync, per account. Fail closed: a state missing after the
// marker, corrupt, unsafe or of another tenant never reads as "no quota yet"; it blocks the account
// (manual recovery: remove both files a day after its last call). Transient IO is retryable
// (QUOTA_STATE_IO). One account's operations are serialized; errors carry codes, never contents.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  type QuotaKind,
  quotaKindSchema,
  quotaLists,
  type QuotaSnapshot,
  quotaSnapshotSchema,
  quotaWindowFull,
  type SendLimits,
  withReservation,
} from '../channel/send-limits.js';
import { scopeId } from '../config.js';
import { MAX_QUOTA_SKEW_MS } from '../session/ipc.js';

const scopeSchema = z.strictObject({ tenantId: scopeId, channelAccountId: scopeId });
// A GatewayAccount from the config (kind 'zalo_personal') is an account too.
const argSchema = scopeSchema.extend({ kind: z.literal('zalo_personal').optional() });
export type QuotaAccount = z.input<typeof argSchema>;
type Scope = z.infer<typeof scopeSchema>;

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
  | 'QUOTA_CLOCK_FAILED'
  | 'QUOTA_ACCOUNT_TERMINAL'
  | 'QUOTA_WINDOW_FULL'
  | 'QUOTA_STATE_MISSING'
  | 'QUOTA_STATE_CORRUPT'
  | 'QUOTA_STATE_SCOPE_MISMATCH'
  | 'QUOTA_SNAPSHOT_MALFORMED'
  | 'QUOTA_STATE_UNSAFE'
  | 'QUOTA_STATE_IO';

/** Codes of a failed attempt, not of a stored state: retry later, never block the account. */
const RETRYABLE: ReadonlySet<QuotaStoreCode> = new Set(['QUOTA_STATE_IO', 'QUOTA_CLOCK_FAILED']);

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
 * its terminal marker (non-null: never restart it automatically), or why it cannot start:
 * `retryable` (transient IO, a clock) → try again later; otherwise the account is blocked.
 */
export type QuotaState =
  | { ok: true; snapshot: QuotaSnapshot | null; terminal: TerminalMarker | null }
  | { ok: false; code: QuotaStoreCode; retryable: boolean };

/** The `quota_ack` outcome. `unavailable`: not recorded, the call must not start. */
export type ReserveResult =
  { outcome: 'recorded' } | { outcome: 'unavailable'; code: QuotaStoreCode };

/** The filesystem calls the store makes (tests inject failures). */
export type QuotaFs = Pick<
  typeof fsp,
  'lstat' | 'mkdir' | 'open' | 'readdir' | 'rename' | 'rm' | 'writeFile'
>;

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** Three lists of at most MAX_RESTORED_STARTS epoch-ms integers fit well below this. */
const MAX_BYTES = 64 * 1024;
// O_NONBLOCK: a FIFO opens at once and then fails the regular-file check instead of hanging.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** What a path is (a symlink, a directory, a device), not a transient failure: blocks. */
const UNSAFE = new Set(['ELOOP', 'EISDIR', 'ENXIO', 'ENOTDIR']);
const errCode = (err: unknown) => (err as { code?: unknown } | null)?.code;
const asStoreError = (err: unknown) =>
  err instanceof QuotaStoreError
    ? err
    : new QuotaStoreError(
        UNSAFE.has(errCode(err) as string) ? 'QUOTA_STATE_UNSAFE' : 'QUOTA_STATE_IO',
        err,
      );
const failed = (err: unknown): QuotaState => {
  const { code } = asStoreError(err);
  return { ok: false, code, retryable: RETRYABLE.has(code) };
};

/** `marker`: the `.init` marker exists (a read writes a missing one for a found state). */
type Read = { state: QuotaState; marker: boolean };

export class DevQuotaStore {
  readonly #dir: string;
  readonly #limits: SendLimits;
  readonly #wallNow: () => number;
  readonly #fs: QuotaFs;
  /** quota/ was made (or found) a real directory and the data directory fsynced, once. */
  #dirReady = false;
  /** Per account (at most MAX_ACCOUNTS): the tail of its operations (never rejects). */
  readonly #tails = new Map<string, Promise<void>>();

  /** `limits`: the resolved limits the children run with (never changed here, Q-01). */
  constructor(
    dataDir: string,
    limits: SendLimits,
    options: { wallNow?: () => number; fs?: QuotaFs } = {},
  ) {
    this.#dir = join(dataDir, 'quota');
    this.#limits = limits;
    this.#wallNow = options.wallNow ?? Date.now;
    this.#fs = options.fs ?? fsp;
  }

  /**
   * The state to start the account with; removes the account's temp files a crash left behind.
   * Rejects only for an invalid account (a bug).
   */
  async load(account: QuotaAccount): Promise<QuotaState> {
    const scope = this.#scope(account);
    return await this.#serial(scope, async () => {
      try {
        await this.#removeTemps(scope);
        return (await this.#read(scope)).state;
      } catch (err) {
        return failed(err);
      }
    });
  }

  /**
   * Records a call of `kind` at `at` (reservationTime(), epoch ms; never earlier than this store's
   * clock, so a stale one is never pruned; over MAX_QUOTA_SKEW_MS ahead is refused) and answers
   * `recorded` only once durable. Never rejects: anything else (bad request, a full window, blocked
   * or terminal account, IO) is `unavailable`, at worst with the reservation stored (an over-count).
   */
  async reserve(account: QuotaAccount, kind: QuotaKind, at: number): Promise<ReserveResult> {
    let scope: Scope;
    try {
      scope = this.#scope(account);
    } catch (err) {
      return { outcome: 'unavailable', code: asStoreError(err).code };
    }
    return await this.#serial(scope, async (): Promise<ReserveResult> => {
      try {
        const wall = this.#clock();
        const valid =
          quotaKindSchema.safeParse(kind).success && Number.isSafeInteger(at) && at >= 0;
        if (!valid || at > wall + MAX_QUOTA_SKEW_MS) {
          throw new QuotaStoreError('QUOTA_REQUEST_INVALID');
        }
        const { state, marker } = await this.#read(scope);
        if (!state.ok) return { outcome: 'unavailable', code: state.code };
        if (state.terminal) throw new QuotaStoreError('QUOTA_ACCOUNT_TERMINAL');
        const time = Math.max(at, wall);
        if (quotaWindowFull(this.#limits, state.snapshot, kind, time)) {
          throw new QuotaStoreError('QUOTA_WINDOW_FULL');
        }
        const lists = quotaLists(kind);
        const quota = withReservation(this.#limits, state.snapshot, lists, time, wall);
        await this.#write(scope, quota, null, marker);
        return { outcome: 'recorded' };
      } catch (err) {
        return { outcome: 'unavailable', code: asStoreError(err).code };
      }
    });
  }

  /** Durably marks the account terminal, keeping its quota; rejects with the code if it cannot. */
  async markTerminal(account: QuotaAccount, reason: TerminalReason): Promise<void> {
    if (!terminalReasonSchema.safeParse(reason).success) {
      throw new QuotaStoreError('QUOTA_REQUEST_INVALID');
    }
    await this.#update(account, reason);
  }

  /** The owner restored the session (QR scanned again): automatic restarts are allowed again. */
  async clearTerminal(account: QuotaAccount): Promise<void> {
    await this.#update(account, null);
  }

  async #update(account: QuotaAccount, reason: TerminalReason | null): Promise<void> {
    const scope = this.#scope(account);
    await this.#serial(scope, async () => {
      try {
        const terminal = reason === null ? null : { reason, at: this.#clock() };
        const { state, marker } = await this.#read(scope);
        // A blocked account stays blocked: its quota is unknown, so it is never rewritten.
        if (!state.ok) throw new QuotaStoreError(state.code);
        if (state.terminal === null && terminal === null) return;
        const quota = state.snapshot ?? { sends: [], bulk: [], lookups: [] };
        await this.#write(scope, quota, terminal, marker);
      } catch (err) {
        throw asStoreError(err);
      }
    });
  }

  #clock(): number {
    let t: number;
    try {
      t = this.#wallNow();
    } catch (cause) {
      throw new QuotaStoreError('QUOTA_CLOCK_FAILED', cause);
    }
    if (!Number.isSafeInteger(t) || t < 0) throw new QuotaStoreError('QUOTA_CLOCK_FAILED');
    return t;
  }

  #scope(account: unknown): Scope {
    const parsed = argSchema.safeParse(account);
    if (!parsed.success) throw new QuotaStoreError('QUOTA_SCOPE_INVALID');
    return { tenantId: parsed.data.tenantId, channelAccountId: parsed.data.channelAccountId };
  }

  #paths({ channelAccountId: id }: Scope) {
    return { state: join(this.#dir, `${id}.json`), marker: join(this.#dir, `${id}.init`) };
  }

  /** Runs `fn` after every earlier operation on the same account; other accounts never wait. */
  #serial<T>(scope: Scope, fn: () => Promise<T>): Promise<T> {
    const key = scope.channelAccountId;
    const run = (this.#tails.get(key) ?? Promise.resolve()).then(fn);
    this.#tails.set(key, run.then(ignore, ignore));
    return run;
  }

  /** Throws only transient (retryable) or unsafe-path errors; a bad state is a blocked state. */
  async #read(scope: Scope): Promise<Read> {
    const paths = this.#paths(scope);
    const fresh: Read = { state: { ok: true, snapshot: null, terminal: null }, marker: false };
    // No quota/ at all: nothing was ever stored for any account.
    if (!this.#dirReady && !(await this.#dirExists())) return fresh;
    const text = await this.#readSafely(paths.state);
    const marker = (await this.#stat(paths.marker)) !== null;
    if (text === null) return marker ? { state: blocked('QUOTA_STATE_MISSING'), marker } : fresh;
    const state = parseState(text, scope);
    // A crash between the first state file and its marker: the marker follows now.
    if (state.ok && !marker) await this.#replace(paths.marker, scope, scope);
    return { state, marker: true };
  }

  /** The file's text, or null when there is none; only a small, regular, owner-only file. */
  async #readSafely(path: string): Promise<string | null> {
    let file;
    try {
      file = await this.#fs.open(path, READ_FLAGS);
    } catch (err) {
      if (errCode(err) === 'ENOENT') return null;
      throw err;
    }
    try {
      const st = await file.stat();
      if (!st.isFile() || st.size > MAX_BYTES || (st.mode & 0o077) !== 0) {
        throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
      }
      // Bounded even if the file grew since fstat: one byte more than allowed is unsafe.
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let total = 0;
      for (let n = -1; n !== 0 && total <= MAX_BYTES; total += n) {
        n = (await file.read(buffer, total, buffer.length - total, total)).bytesRead;
      }
      if (total > MAX_BYTES) throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
      return buffer.toString('utf8', 0, total);
    } finally {
      await file.close();
    }
  }

  /** Whether quota/ exists; as in credentials.ts it must be a real directory, never a symlink. */
  async #dirExists(): Promise<boolean> {
    const st = await this.#stat(this.#dir);
    if (st && !st.isDirectory()) throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
    return st !== null;
  }

  /** Any entry at `path`, even an unsafe one, counts (fail closed); only ENOENT is none. */
  async #stat(path: string) {
    try {
      return await this.#fs.lstat(path);
    } catch (err) {
      if (errCode(err) === 'ENOENT') return null;
      throw err;
    }
  }

  /** Deletes this account's `.<channelAccountId>.<uuid>.tmp` files (a crash mid-write). */
  async #removeTemps(scope: Scope): Promise<void> {
    if (!(await this.#dirExists())) return;
    const prefix = `.${scope.channelAccountId}.`;
    for (const name of await this.#fs.readdir(this.#dir)) {
      if (name.startsWith(prefix) && name.endsWith('.tmp')) {
        await this.#fs.rm(join(this.#dir, name), { force: true });
      }
    }
  }

  async #write(s: Scope, quota: QuotaSnapshot, terminal: TerminalMarker | null, marker: boolean) {
    if (!this.#dirReady) {
      await this.#fs.mkdir(this.#dir, { recursive: true, mode: DIR_MODE });
      if (!(await this.#dirExists())) throw new QuotaStoreError('QUOTA_STATE_IO');
      // quota/'s own entry must survive a crash too, or a restart reads "never initialized".
      await this.#sync(dirname(this.#dir));
      this.#dirReady = true;
    }
    const paths = this.#paths(s);
    await this.#replace(paths.state, { version: 1, ...s, quota, terminal }, s);
    // Only after the first state is durable: a failed first write leaves no marker behind.
    if (!marker) await this.#replace(paths.marker, s, s);
  }

  /** Atomic, durable replacement: the old file or the new one, never a partial one. */
  async #replace(path: string, body: object, scope: Scope): Promise<void> {
    const temp = join(this.#dir, `.${scope.channelAccountId}.${randomUUID()}.tmp`);
    try {
      // 'wx' (O_EXCL) never follows or reuses a path; the mode applies at creation; flush = fsync.
      const text = JSON.stringify(body);
      await this.#fs.writeFile(temp, text, { flag: 'wx', mode: FILE_MODE, flush: true });
      await this.#fs.rename(temp, path);
    } catch (err) {
      await this.#fs.rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
    // Not best effort (unlike credentials.ts): `recorded` promises the rename survives a crash.
    await this.#sync(this.#dir);
  }

  async #sync(dir: string): Promise<void> {
    const handle = await this.#fs.open(dir, 'r');
    await handle.sync().finally(() => handle.close());
  }
}

const ignore = () => undefined;
const blocked = (code: QuotaStoreCode): QuotaState => ({ ok: false, code, retryable: false });

function parseState(text: string, scope: Scope): QuotaState {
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
