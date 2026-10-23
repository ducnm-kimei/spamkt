// The gateway's supervisor (ADR 0001, invariants 5-7): one session child per configured account,
// forked by an injected function; credentials leave the encrypted store only in the IPC `start`,
// new ones are saved. A child's end is decided once its IPC is drained, by the highest verdict
// (RANK); a restart concerns that account only, 10 s doubling to 5 min, at most 10 a rolling hour.
// Persisted (markTerminal): a child's terminal or blocked end and an exhausted restart budget. A
// fault found before the start (config, key, state) blocks in memory only: it recurs every boot.
import type { GatewayAccount } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import { CredentialStoreError, type DevCredentialStore } from '../session/credentials.js';
import * as ipc from '../session/ipc.js';
import { systemScheduler, type Scheduler } from '../session/lifecycle.js';
import { CHILD_EXIT, type ExitKind, SHUTDOWN_TIMEOUT_MS as DRAIN_MS } from '../session/worker.js';
import { type DevQuotaStore, isRetryable, type TerminalReason } from './quota-store.js';

export const RESTART_BASE_MS = 10_000;
export const RESTART_MAX_MS = 5 * 60_000;
export const MAX_RESTARTS_PER_HOUR = 10; // ADR 0001: more in a rolling hour block the account
const HOUR_MS = 60 * 60_000;
/** A run this long was healthy (connect and QR give up sooner): the next wait is 10 s again. */
export const HEALTHY_RUN_MS = 10 * 60_000;
/** A child asked to stop (or cut off from IPC) drains for its own bound, then gets SIGKILL. */
export const STOP_KILL_MS = DRAIN_MS + 15_000; // + its exit grace (1 s) and a margin
export const IPC_SETTLE_MS = 2_000; // after `exit`, the last IPC messages may still come
export const STOP_FLUSH_MS = 30_000; // stop()'s bound past the kill, then on pending writes

/** What the supervisor needs of a forked child (node's ChildProcess fits). */
export interface SessionChild {
  readonly pid?: number | undefined;
  readonly connected: boolean;
  send(message: ipc.SupervisorMessage, callback: (error: Error | null) => void): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'disconnect' | 'error', listener: () => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}
type Resting = 'terminal' | 'blocked' | 'stopped';
export type AccountState = 'idle' | 'starting' | 'running' | 'waiting' | Resting;

export interface SupervisorDeps {
  accounts: readonly GatewayAccount[];
  fork: (account: GatewayAccount) => SessionChild;
  credentials: Pick<DevCredentialStore, 'load' | 'save'>;
  quota: Pick<DevQuotaStore, 'load' | 'reserve' | 'markTerminal'>;
  log: GatewayLogger;
  scheduler?: Scheduler;
  now?: () => number; // monotonic: restart budget and backoff
  wallNow?: () => number; // epoch ms: the quota skew check
}

/** Verdicts, whatever their order of arrival: the highest wins; none is a restart. */
const RANK = { stopped: 1, qr_declined: 2, taken_over: 3, blocked: 4 } as const;
type Verdict = keyof typeof RANK;
class Run {
  verdict: Verdict | null = null;
  code: number | null | undefined = undefined; // undefined: not exited; null: a signal
  ipcClosed = false;
  timer: unknown = null; // SIGKILL before the exit, the IPC settle wait after it
  end = () => undefined as void;
  readonly done = new Promise<void>((resolve) => (this.end = resolve));
  child!: SessionChild;
  gen = 0; // the slot's generation when forked
  startedAt = 0; // monotonic
}
class Slot {
  state: AccountState = 'idle';
  gen = 0;
  run: Run | null = null;
  launching: Promise<void> | null = null; // a launch preparing (stores read)
  timer: unknown = null; // the scheduled restart
  restarts: number[] = []; // monotonic times within the rolling hour (the budget)
  step = 0; // the backoff exponent, reset after a healthy run
  writes = Promise.resolve(); // saves, reservations, marker writes, in order; never rejects
  wake: (() => void) | null = null; // ends a marker retry's wait (stop: one final attempt)
  scope!: ipc.IpcScope;
  log!: GatewayLogger;
  constructor(readonly account: GatewayAccount) {}
}
type Prepared = { start: ipc.SupervisorMessage } | { kind: 'restart' | Resting; code: string };

export class Supervisor {
  readonly #d: SupervisorDeps;
  readonly #slots = new Map<string, Slot>();
  readonly #scheduler: Scheduler;
  readonly #now: () => number;
  readonly #wall: () => number;
  #stopping: Promise<void> | null = null;

  constructor(deps: SupervisorDeps) {
    this.#d = deps;
    this.#scheduler = deps.scheduler ?? systemScheduler;
    this.#now = deps.now ?? (() => performance.now());
    this.#wall = deps.wallNow ?? Date.now;
    for (const account of deps.accounts) {
      const scope = { tenantId: account.tenantId, channelAccountId: account.channelAccountId };
      const slot = Object.assign(new Slot(account), { scope, log: deps.log.child(scope) });
      this.#slots.set(account.channelAccountId, slot);
    }
  }

  /** Launches the accounts never started; idempotent (a running, waiting or ended one is kept). */
  start(): void {
    for (const slot of this.#slots.values()) if (slot.state === 'idle') void this.#launch(slot);
  }

  state(channelAccountId: string): AccountState | undefined {
    return this.#slots.get(channelAccountId.toLowerCase())?.state;
  }

  /** Stops every child and launch (bounded), then the queued writes (a retry: one last try). */
  stop(): Promise<void> {
    return (this.#stopping ??= (async () => {
      const slots = [...this.#slots.values()];
      const exits = slots.map((slot) => {
        if (slot.timer !== null) this.#scheduler.clearTimeout(slot.timer);
        slot.timer = null;
        if (slot.state === 'waiting' || slot.state === 'idle') slot.state = 'stopped';
        return slot.run ? this.#stopChild(slot, slot.run, 'stopped') : slot.launching;
      });
      const gone = await this.#within(Promise.all(exits), STOP_KILL_MS + STOP_FLUSH_MS);
      for (const slot of slots) slot.wake?.();
      const flushed = await this.#within(Promise.all(slots.map((s) => s.writes)), STOP_FLUSH_MS);
      if (!gone || !flushed) this.#d.log.error(GATEWAY_LOG.sessionError, { code: 'STOP_TIMEOUT' });
    })());
  }

  #launch(slot: Slot): Promise<void> {
    if (this.#stopping || slot.run || slot.launching) return Promise.resolve();
    slot.state = 'starting';
    const failed = { kind: 'blocked', code: 'SUPERVISOR_PREPARE_FAILED' } as const;
    return (slot.launching = this.#prepare(slot)
      .catch((): Prepared => failed)
      .then((prepared) => {
        slot.launching = null;
        if (!('start' in prepared)) {
          slot.log.warn(GATEWAY_LOG.sessionError, { code: prepared.code });
          return this.#ended(slot, prepared.kind, prepared.code, null); // a marker is not rewritten
        }
        if (this.#stopping) slot.state = 'stopped';
        else this.#spawn(slot, prepared.start);
      }));
  }

  /** The `start` message, or why not: retryable IO restarts; a marker, bad state or key does not. */
  async #prepare(slot: Slot): Promise<Prepared> {
    const quota = await this.#d.quota.load(slot.account);
    if (!quota.ok) return { kind: quota.retryable ? 'restart' : 'blocked', code: quota.code };
    const marked = quota.terminal?.reason; // as stored: blocked stays blocked after a reboot
    if (marked) return { kind: marked === 'blocked' ? marked : 'terminal', code: 'MARKED' };
    const credentials = await this.#d.credentials.load(slot.account).catch((err: unknown) => {
      const code = err instanceof CredentialStoreError ? err.code : 'CREDENTIALS_IO';
      return { kind: code === 'CREDENTIALS_IO' ? 'restart' : 'blocked', code } as const;
    });
    if (credentials && 'kind' in credentials) return credentials;
    const { account, scope } = slot;
    const raw = { type: 'start', ...scope, account, credentials, quota: quota.snapshot };
    return { start: ipc.parseSupervisorMessage(raw, scope) };
  }

  #spawn(slot: Slot, start: ipc.SupervisorMessage): void {
    let child: SessionChild;
    try {
      child = this.#d.fork(slot.account);
    } catch {
      return this.#ended(slot, 'restart', 'FORK_FAILED', null);
    }
    const run = Object.assign(new Run(), { child, gen: ++slot.gen, startedAt: this.#now() });
    slot.run = run;
    slot.state = 'running';
    child.on('message', (raw: unknown) => this.#onMessage(slot, run, raw));
    child.on('exit', (code: number | null) => this.#onExit(slot, run, code));
    child.on('disconnect', () => this.#onDisconnect(slot, run));
    child.on('error', () => {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'CHILD_PROCESS_ERROR' });
      if (child.pid !== undefined) return;
      run.ipcClosed = true; // never spawned: no exit, no IPC follows
      this.#onExit(slot, run, null);
    });
    void this.#post(run, start).then((ok) => ok || this.#signal(run, 'SIGTERM'));
  }

  #onMessage(slot: Slot, run: Run, raw: unknown): void {
    // Generation-bound: a later child exists. The current one's messages count until its IPC is
    // drained (they may come after `exit`): a takeover, a fault or new credentials still count.
    if (run.gen !== slot.gen) {
      return slot.log.warn(GATEWAY_LOG.ipcRejected, { code: 'IPC_STALE_CHILD' });
    }
    let m: ipc.ChildMessage;
    try {
      m = ipc.parseChildMessage(raw, slot.scope, this.#wall());
    } catch (err) {
      const code = err instanceof ipc.IpcError ? err.code : 'IPC_INVALID';
      slot.log.warn(GATEWAY_LOG.ipcRejected, { code });
      // Another account's data from this child: blocked and persisted, never served again.
      if (code === 'IPC_SCOPE_MISMATCH') void this.#stopChild(slot, run, 'blocked');
      return;
    }
    if (m.type === 'quota_request') return this.#queue(slot, () => this.#reserve(slot, run, m));
    if (m.type === 'credentials') return this.#queue(slot, () => this.#save(slot, m));
    if (m.type !== 'status') return; // send results: no sends yet (j1); QR notices: S0-10i
    const { state, closeCode } = m.status;
    slot.log.info(GATEWAY_LOG.sessionState, { state, closeCode: closeCode ?? undefined });
    if (state === 'taken_over') raise(run, 'taken_over');
  }

  /** In order after the account's earlier writes; stop() waits for them. */
  #queue(slot: Slot, write: () => Promise<void>): void {
    slot.writes = slot.writes.then(write);
  }

  async #save(slot: Slot, { credentials }: Extract<ipc.ChildMessage, { type: 'credentials' }>) {
    try {
      await this.#d.credentials.save(slot.account, credentials);
      slot.log.info(GATEWAY_LOG.credentialsSaved);
    } catch (err) {
      const code = err instanceof CredentialStoreError ? err.code : 'CREDENTIALS_IO';
      slot.log.warn(GATEWAY_LOG.credentialsRejected, { code });
    }
  }

  /** Stores the call at max(at, now) past the skew check (#118), then answers (none: over-count). */
  async #reserve(slot: Slot, run: Run, m: ipc.QuotaRequest): Promise<void> {
    if (run.code !== undefined) return; // exited: nothing to answer, nothing reserved
    const now = ipc.reservationTime(m, this.#wall());
    const result =
      now === null
        ? ({ outcome: 'unavailable', code: 'QUOTA_CLOCK_SKEW' } as const)
        : await this.#d.quota.reserve(slot.account, m.kind, Math.max(m.at, now)); // never rejects
    const warn = (code: string) => slot.log.warn(GATEWAY_LOG.sessionError, { code });
    if (result.outcome === 'unavailable') warn(result.code);
    else if (result.overCeiling) warn('QUOTA_OVER_CEILING'); // recorded all the same (h1)
    const ack = { type: 'quota_ack', ...slot.scope, requestId: m.requestId, kind: m.kind } as const;
    void this.#post(run, { ...ack, outcome: result.outcome });
  }

  /** Usually right before a normal `exit`: no warning; SIGKILL only if no exit ever follows. */
  #onDisconnect(slot: Slot, run: Run): void {
    run.ipcClosed = true;
    if (run.code === undefined) this.#armKill(slot, run);
    else this.#finish(slot, run);
  }

  #onExit(slot: Slot, run: Run, code: number | null): void {
    if (run.code !== undefined) return;
    run.code = code;
    if (run.timer !== null) this.#scheduler.clearTimeout(run.timer);
    run.timer = null;
    if (run.ipcClosed) return this.#finish(slot, run);
    run.timer = this.#scheduler.setTimeout(() => this.#finish(slot, run), IPC_SETTLE_MS);
  }

  /** The child's end, once its IPC is drained; idempotent. */
  #finish(slot: Slot, run: Run): void {
    if (run.timer !== null) this.#scheduler.clearTimeout(run.timer);
    run.timer = null;
    if (slot.run !== run) return;
    slot.run = null;
    if (run.code === CHILD_EXIT.terminal) raise(run, 'qr_declined'); // QR declined or expired
    if (run.code === CHILD_EXIT.blocked) raise(run, 'blocked'); // scope or configuration
    if (this.#stopping) raise(run, 'stopped');
    if (this.#now() - run.startedAt >= HEALTHY_RUN_MS) slot.step = 0;
    const { verdict: v } = run; // 1, a crash, a signal, an exit 0 nobody asked for: restart
    const kind: ExitKind =
      v === null ? 'restart' : v === 'stopped' || v === 'blocked' ? v : 'terminal';
    const code = `EXIT_${(v ?? kind).toUpperCase()}`;
    slot.log.warn(GATEWAY_LOG.childExited, { code });
    this.#ended(slot, kind, code, v === null || v === 'stopped' ? null : v);
    run.end(); // after the marker write is queued: stop() awaits it
  }

  /** What follows a child's end (or a failed start): a backoff restart, or the account rests. */
  #ended(slot: Slot, kind: ExitKind, code: string, mark: TerminalReason | null): void {
    if (kind === 'restart' && !this.#stopping) {
      const now = this.#now();
      slot.restarts = slot.restarts.filter((t) => now - t < HOUR_MS);
      if (slot.restarts.length < MAX_RESTARTS_PER_HOUR) return this.#restartLater(slot, code, now);
      slot.log.error(GATEWAY_LOG.childExited, { code: 'RESTART_BUDGET_EXHAUSTED' });
      [kind, mark] = ['blocked', 'blocked'];
    }
    slot.state = kind === 'restart' ? 'stopped' : kind;
    if (mark !== null) this.#queue(slot, () => this.#mark(slot, mark));
  }

  /**
   * Persists the end. A retryable failure is retried with backoff (an unref'd timer), and once
   * more when stop() wakes it; any other gives up with its code. The account rests meanwhile.
   */
  async #mark(slot: Slot, reason: TerminalReason): Promise<void> {
    for (let delay = RESTART_BASE_MS; ; delay = Math.min(delay * 2, RESTART_MAX_MS)) {
      try {
        return await this.#d.quota.markTerminal(slot.account, reason);
      } catch (err) {
        slot.log.error(GATEWAY_LOG.sessionError, { err }); // its type and code only
        if (!isRetryable(err) || this.#stopping) return;
      }
      await new Promise<void>((resolve) => {
        const timer = this.#scheduler.setTimeout(() => slot.wake?.(), delay);
        (timer as { unref?: () => void } | null)?.unref?.();
        slot.wake = () => {
          this.#scheduler.clearTimeout(timer);
          slot.wake = null;
          resolve();
        };
      });
    }
  }

  #restartLater(slot: Slot, code: string, now: number): void {
    slot.restarts.push(now);
    const attempt = slot.restarts.length;
    const delay = Math.min(RESTART_BASE_MS * 2 ** slot.step++, RESTART_MAX_MS);
    slot.state = 'waiting';
    slot.log.info(GATEWAY_LOG.childRestartScheduled, { code, attempt, durationMs: delay });
    slot.timer = this.#scheduler.setTimeout(() => {
      slot.timer = null;
      void this.#launch(slot);
    }, delay);
  }

  /** Raises `run`'s verdict first (even after its exit, before its IPC is drained), then stops it. */
  #stopChild(slot: Slot, run: Run, verdict: 'stopped' | 'blocked'): Promise<void> {
    raise(run, verdict);
    if (run.code !== undefined) return run.done;
    const stop = { type: 'stop', ...slot.scope } as const;
    void this.#post(run, stop).then((ok) => ok || this.#signal(run, 'SIGTERM'));
    this.#armKill(slot, run);
    return run.done;
  }

  #armKill(slot: Slot, run: Run): void {
    run.timer ??= this.#scheduler.setTimeout(() => {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'CHILD_KILLED' });
      this.#signal(run, 'SIGKILL');
    }, STOP_KILL_MS);
  }

  #signal(run: Run, signal: NodeJS.Signals): void {
    if (run.code === undefined) run.child.kill(signal);
  }

  /** True once handed to the IPC channel; false when the child is gone or the write failed. */
  #post(run: Run, message: ipc.SupervisorMessage): Promise<boolean> {
    if (run.code !== undefined || !run.child.connected) return Promise.resolve(false);
    return new Promise((resolve) => void run.child.send(message, (error) => resolve(!error)));
  }

  async #within(work: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: unknown;
    const late = new Promise<false>(
      (r) => (timer = this.#scheduler.setTimeout(() => r(false), ms)),
    );
    const settled = await Promise.race([work.then(() => true), late]);
    this.#scheduler.clearTimeout(timer);
    return settled;
  }
}

/** Raises `run`'s verdict to `verdict` unless a higher one is already there. */
function raise(run: Run, verdict: Verdict): void {
  if (run.verdict === null || RANK[verdict] > RANK[run.verdict]) run.verdict = verdict;
}
