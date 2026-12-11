// DEVELOPMENT-ONLY persisted send quota per Zalo account (production: DB, S2; invariant 6): quota/
// (0700, ours) under ZALO_DATA_DIR holds per account <id>.json (0600, ours) and <id>.init, made
// durable right AFTER the first state. Writes are temp + fsync + rename + directory fsync. Fail
// closed: a state missing after its marker, corrupt, unsafe or of another tenant blocks the account
// (never "no quota yet"); transient IO is retryable. The store records only: the child's windows
// are the one enforcer. Serialized per account; errors carry codes, never contents.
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
const argSchema = scopeSchema.extend({ kind: z.literal('zalo_personal').optional() });
export type QuotaAccount = z.input<typeof argSchema>; // a config GatewayAccount too
type Scope = z.infer<typeof scopeSchema>;

/** Why an account must not be restarted automatically, even after a supervisor restart. */
const REASONS = ['taken_over', 'qr_declined', 'unknown_terminal', 'blocked'] as const;
export const terminalReasonSchema = z.enum(REASONS);
export type TerminalReason = z.infer<typeof terminalReasonSchema>;
const terminalSchema = z.strictObject({ reason: terminalReasonSchema, at: z.int().nonnegative() });
export type TerminalMarker = z.infer<typeof terminalSchema>;

const fileSchema = scopeSchema.extend({
  version: z.literal(1),
  quota: z.unknown(), // parsed on its own (strict, as the start message), with its own code
  terminal: terminalSchema.nullable(),
});

export type QuotaStoreCode =
  | 'QUOTA_SCOPE_INVALID'
  | 'QUOTA_REQUEST_INVALID'
  | 'QUOTA_CLOCK_FAILED'
  | 'QUOTA_ACCOUNT_TERMINAL'
  | 'QUOTA_STATE_MISSING'
  | 'QUOTA_STATE_CORRUPT'
  | 'QUOTA_STATE_SCOPE_MISMATCH'
  | 'QUOTA_SNAPSHOT_MALFORMED'
  | 'QUOTA_STATE_UNSAFE'
  | 'QUOTA_STATE_IO';

/** Codes of a failed attempt, not of a stored state: retry later, never block the account. */
const RETRYABLE: ReadonlySet<QuotaStoreCode> = new Set(['QUOTA_STATE_IO', 'QUOTA_CLOCK_FAILED']);
export const isRetryable = (e: unknown) => e instanceof QuotaStoreError && RETRYABLE.has(e.code);

export class QuotaStoreError extends Error {
  override readonly name = 'QuotaStoreError';
  readonly code: QuotaStoreCode;

  constructor(code: QuotaStoreCode, cause?: unknown) {
    super(`Zalo account quota: ${code}`, { cause });
    this.code = code;
  }
}

/**
 * The snapshot for the `start` message (null: never initialized) and the terminal marker (non-null:
 * never restart automatically), or why it cannot start: `retryable` or blocked.
 */
export type QuotaState =
  | { ok: true; snapshot: QuotaSnapshot | null; terminal: TerminalMarker | null }
  | { ok: false; code: QuotaStoreCode; retryable: boolean };

/**
 * The `quota_ack` outcome (`unavailable`: the call must not start). `overCeiling`: a stored window
 * was already full; recorded all the same, for the supervisor to log as QUOTA_OVER_CEILING.
 */
export type ReserveResult =
  { outcome: 'recorded'; overCeiling: boolean } | { outcome: 'unavailable'; code: QuotaStoreCode };

/** The filesystem calls the store makes (tests inject failures). */
export type QuotaFs = Pick<
  typeof fsp,
  'lstat' | 'mkdir' | 'open' | 'readdir' | 'rename' | 'rm' | 'writeFile'
>;
type Options = { wallNow?: () => number; fs?: QuotaFs };

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_BYTES = 64 * 1024; // three lists of at most MAX_RESTORED_STARTS fit well below
// O_NONBLOCK: a FIFO opens at once and then fails the regular-file check instead of hanging.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const UNSAFE = new Set(['ELOOP', 'EISDIR', 'ENXIO', 'ENOTDIR']); // what a path is: blocks
const errCode = (err: unknown) => (err as { code?: unknown } | null)?.code;
const asStoreError = (err: unknown) =>
  err instanceof QuotaStoreError
    ? err
    : new QuotaStoreError(
        UNSAFE.has(errCode(err) as string) ? 'QUOTA_STATE_UNSAFE' : 'QUOTA_STATE_IO',
        err,
      );
const notOk = (code: QuotaStoreCode): QuotaState => ({
  ok: false,
  code,
  retryable: RETRYABLE.has(code),
});
const unavailable = (err: unknown): ReserveResult => ({
  outcome: 'unavailable',
  code: asStoreError(err).code,
});
const orNull = (err: unknown): null => {
  if (errCode(err) === 'ENOENT') return null;
  throw err;
};
/** Ours only: owned by this process's user (where there are uids), none of the `forbidden` bits. */
const owned = (st: { uid: number; mode: number }, forbidden: number) =>
  (process.getuid === undefined || st.uid === process.getuid()) && (st.mode & forbidden) === 0;
const ignore = () => undefined;

type Read = { state: QuotaState; marker: boolean };

export class DevQuotaStore {
  readonly #dir: string;
  readonly #limits: SendLimits;
  readonly #wallNow: () => number;
  readonly #fs: QuotaFs;
  /** quota/ was checked and made durable; reset by any failed write (it may have gone). */
  #dirReady = false;
  /** The first directory mkdir made whose parent is not fsynced yet. */
  #unsynced: string | undefined;
  /** Per account with an operation pending: the tail of its operations (never rejects). */
  readonly #tails = new Map<string, Promise<void>>();

  /** `limits`: the resolved limits the children run with (never changed here). */
  constructor(dataDir: string, limits: SendLimits, options: Options = {}) {
    this.#dir = join(dataDir, 'quota');
    this.#limits = limits;
    this.#wallNow = options.wallNow ?? Date.now;
    this.#fs = options.fs ?? fsp;
  }

  /** The state to start with; removes the account's crash-left temps. Rejects for a bad account. */
  async load(account: QuotaAccount): Promise<QuotaState> {
    return await this.#serial(this.#scope(account), async (scope) => {
      try {
        const wall = this.#clock();
        await this.#removeTemps(scope);
        return (await this.#read(scope, wall)).state;
      } catch (err) {
        return notOk(asStoreError(err).code);
      }
    });
  }

  /**
   * Records a call of `kind` at `at` (reservationTime(), epoch ms; never earlier than this store's
   * clock, so a stale one is never pruned; over MAX_QUOTA_SKEW_MS ahead is refused) and answers
   * `recorded` only once durable. Never rejects: anything else (bad request, blocked or terminal
   * account, IO) is `unavailable`, at worst with the reservation stored (an over-count).
   */
  async reserve(account: QuotaAccount, kind: QuotaKind, at: number): Promise<ReserveResult> {
    try {
      return await this.#serial(this.#scope(account), async (scope): Promise<ReserveResult> => {
        const wall = this.#clock();
        const valid =
          quotaKindSchema.safeParse(kind).success && Number.isSafeInteger(at) && at >= 0;
        if (!valid || at > wall + MAX_QUOTA_SKEW_MS) {
          throw new QuotaStoreError('QUOTA_REQUEST_INVALID');
        }
        const { state, marker } = await this.#read(scope, wall);
        if (!state.ok) return { outcome: 'unavailable', code: state.code };
        if (state.terminal) throw new QuotaStoreError('QUOTA_ACCOUNT_TERMINAL');
        const time = Math.max(at, wall);
        const overCeiling = quotaWindowFull(this.#limits, state.snapshot, kind, time);
        const lists = quotaLists(kind);
        const quota = withReservation(this.#limits, state.snapshot, lists, time, wall);
        await this.#write(scope, quota, null, marker);
        return { outcome: 'recorded', overCeiling };
      });
    } catch (err) {
      return unavailable(err);
    }
  }

  /** Durably marks the account terminal, keeping its quota; rejects with the code if it cannot. */
  async markTerminal(account: QuotaAccount, reason: TerminalReason): Promise<void> {
    if (!terminalReasonSchema.safeParse(reason).success) {
      throw new QuotaStoreError('QUOTA_REQUEST_INVALID');
    }
    await this.#update(account, reason);
  }

  /** Rescan lifts taken_over, qr_declined and unknown_terminal only; blocked is permanent. */
  async clearTerminal(account: QuotaAccount): Promise<void> {
    await this.#update(account, null);
  }

  async #update(account: QuotaAccount, reason: TerminalReason | null): Promise<void> {
    await this.#serial(this.#scope(account), async (scope) => {
      try {
        const wall = this.#clock();
        const terminal = reason === null ? null : { reason, at: wall };
        const { state, marker } = await this.#read(scope, wall);
        // A blocked account stays blocked: its quota is unknown, so it is never rewritten.
        if (!state.ok) throw new QuotaStoreError(state.code);
        if (reason === null && state.terminal?.reason === 'blocked')
          throw new QuotaStoreError('QUOTA_ACCOUNT_TERMINAL');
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
  #serial<T>(scope: Scope, fn: (scope: Scope) => Promise<T>): Promise<T> {
    const key = scope.channelAccountId;
    const run = (this.#tails.get(key) ?? Promise.resolve()).then(() => fn(scope));
    const tail = run.then(ignore, ignore);
    this.#tails.set(key, tail);
    void tail.then(() => this.#tails.get(key) === tail && this.#tails.delete(key));
    return run;
  }

  /** Throws only transient (retryable) or unsafe-path errors; a bad state is a blocked state. */
  async #read(scope: Scope, wall: number): Promise<Read> {
    const paths = this.#paths(scope);
    const fresh: Read = { state: { ok: true, snapshot: null, terminal: null }, marker: false };
    if (!this.#dirReady && !(await this.#dirExists())) return fresh; // nothing ever stored
    const text = await this.#readSafely(paths.state);
    const marker = (await this.#stat(paths.marker)) !== null;
    if (text === null) return marker ? { state: notOk('QUOTA_STATE_MISSING'), marker } : fresh;
    const state = parseState(text, scope, wall);
    // A crash between the first state file and its marker: the marker follows now.
    if (state.ok && !marker) await this.#replace(paths.marker, scope, scope);
    return { state, marker: true };
  }

  /** The file's text, or null when there is none; only a small, regular file of ours (0600). */
  async #readSafely(path: string): Promise<string | null> {
    const file = await this.#fs.open(path, READ_FLAGS).catch(orNull);
    if (file === null) return null;
    try {
      const st = await file.stat();
      if (!st.isFile() || st.size > MAX_BYTES || !owned(st, 0o077)) {
        throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
      }
      // Sized from fstat; a file that grew since (one byte more is read) is unsafe.
      const buffer = Buffer.alloc(st.size + 1);
      let total = 0;
      for (let n = -1; n !== 0 && total < buffer.length; total += n) {
        n = (await file.read(buffer, total, buffer.length - total, total)).bytesRead;
      }
      if (total > st.size) throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
      return buffer.toString('utf8', 0, total);
    } finally {
      await file.close().catch(ignore); // the first error wins (an unsafe file stays unsafe)
    }
  }

  /** Whether quota/ exists: a real directory of ours (never a symlink), no group/other write. */
  async #dirExists(): Promise<boolean> {
    const st = await this.#stat(this.#dir);
    if (st && !(st.isDirectory() && owned(st, 0o022))) {
      throw new QuotaStoreError('QUOTA_STATE_UNSAFE');
    }
    return st !== null;
  }

  /** Any entry at `path`, even an unsafe one, counts (fail closed); only ENOENT is none. */
  async #stat(path: string) {
    return await this.#fs.lstat(path).catch(orNull);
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
    try {
      if (!this.#dirReady) await this.#makeDir();
      const paths = this.#paths(s);
      await this.#replace(paths.state, { version: 1, ...s, quota, terminal }, s);
      // Only after the first state is durable: a failed first write leaves no marker behind.
      if (!marker) await this.#replace(paths.marker, s, s);
    } catch (err) {
      this.#dirReady = false; // quota/ may be gone: the next write makes it again
      throw err;
    }
  }

  /** Makes quota/ and fsyncs the parent of each directory mkdir made (at least the data dir). */
  async #makeDir(): Promise<void> {
    const made = await this.#fs.mkdir(this.#dir, { recursive: true, mode: DIR_MODE });
    this.#unsynced ??= made;
    if (!(await this.#dirExists())) throw new QuotaStoreError('QUOTA_STATE_IO');
    for (let dir = this.#dir; ; dir = dirname(dir)) {
      await this.#sync(dirname(dir));
      if (this.#unsynced === undefined || dir === this.#unsynced || dir === dirname(dir)) break;
    }
    this.#unsynced = undefined;
    this.#dirReady = true;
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
      await this.#fs.rm(temp, { force: true }).catch(ignore);
      throw err;
    }
    // Not best effort (unlike credentials.ts): `recorded` promises the rename survives a crash.
    await this.#sync(this.#dir);
  }

  async #sync(dir: string): Promise<void> {
    const handle = await this.#fs.open(dir, 'r');
    await handle.sync().finally(() => handle.close().catch(ignore)); // a sync error wins
  }
}

/** A start over MAX_QUOTA_SKEW_MS ahead (the clock stepped back) counts as `wall` and prunes. */
const clampFuture = (quota: QuotaSnapshot, wall: number): QuotaSnapshot => {
  const clamp = (list: number[]) => list.map((t) => (t > wall + MAX_QUOTA_SKEW_MS ? wall : t));
  const { sends, bulk, lookups, profiles } = quota;
  // `profiles` (S15-09) is kept when stored: dropping it would forget profile calls at a restart.
  const kept = profiles === undefined ? {} : { profiles: clamp(profiles) };
  return { sends: clamp(sends), bulk: clamp(bulk), lookups: clamp(lookups), ...kept };
};

function parseState(text: string, scope: Scope, wall: number): QuotaState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return notOk('QUOTA_STATE_CORRUPT'); // the parse error quotes the file
  }
  const file = fileSchema.safeParse(raw);
  if (!file.success) return notOk('QUOTA_STATE_CORRUPT');
  const { tenantId, channelAccountId, quota, terminal } = file.data;
  if (tenantId !== scope.tenantId || channelAccountId !== scope.channelAccountId) {
    return notOk('QUOTA_STATE_SCOPE_MISMATCH');
  }
  // Downgrade to a pre-S15-09 gateway: remove only `profiles` from each quota JSON's `quota`
  // object before starting it; its strict snapshot schema rejects that new key. Keep other lists.
  const snapshot = quotaSnapshotSchema.safeParse(quota);
  if (!snapshot.success) return notOk('QUOTA_SNAPSHOT_MALFORMED');
  return { ok: true, snapshot: clampFuture(snapshot.data, wall), terminal };
}
