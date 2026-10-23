// The gateway's supervisor (ADR 0001, invariants 5-7): one session child per configured account,
// forked by an injected function; credentials leave the encrypted store only in the IPC `start`,
// new ones are saved. A child's end (endOf) is decided once its IPC is drained; a restart concerns
// that account only, 10 s doubling to 5 min, at most 10 a rolling hour (then `blocked`). Terminal
// and blocked ends are persisted, retried until stored. Logs carry codes and scope only.
import type { GatewayAccount } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import { CredentialStoreError, type DevCredentialStore } from '../session/credentials.js';
import type { ZaloCredentials } from '../session/credentials-schema.js';
import * as ipc from '../session/ipc.js';
import { systemScheduler, type Scheduler } from '../session/lifecycle.js';
import { CHILD_EXIT, type ExitKind, SHUTDOWN_TIMEOUT_MS as DRAIN_MS } from '../session/worker.js';
import type { DevQuotaStore, TerminalReason } from './quota-store.js';

export const RESTART_BASE_MS = 10_000;
export const RESTART_MAX_MS = 5 * 60_000;
export const MAX_RESTARTS_PER_HOUR = 10; // ADR 0001: more in a rolling hour block the account
export const RESTART_WINDOW_MS = 60 * 60_000;
/** A run this long was healthy (connect and QR give up sooner): the next wait is 10 s again. */
export const HEALTHY_RUN_MS = 10 * 60_000;
/** A child asked to stop (or cut off from IPC) drains for its own bound, then gets SIGKILL. */
export const STOP_KILL_MS = DRAIN_MS + 15_000; // + its exit grace (1 s) and a margin
export const IPC_SETTLE_MS = 2_000; // after `exit`, the last IPC messages may still come
export const STOP_FLUSH_MS = 30_000; // stop()'s bound on pending saves and marker writes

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

type Run = {
  readonly child: SessionChild;
  readonly gen: number;
  readonly startedAt: number;
  verdict: 'stopped' | 'blocked' | null; // the supervisor's own decision
  takenOver: boolean;
  code: number | null | undefined; // undefined: not exited; null: a signal
  ipcClosed: boolean;
  timer: unknown; // SIGKILL before the exit, the IPC settle wait after it
  readonly done: Promise<void>;
  end: () => void;
};
type Slot = {
  readonly account: GatewayAccount;
  readonly scope: ipc.IpcScope;
  readonly log: GatewayLogger;
  state: AccountState;
  gen: number;
  run: Run | null;
  busy: boolean; // a launch is preparing
  timer: unknown; // the scheduled restart
  restarts: number[]; // monotonic times within the rolling hour (the budget)
  step: number; // the backoff exponent, reset after a healthy run
  writes: Promise<void>; // credential saves and marker writes, in order; never rejects
  marking: number; // marker writes not stored yet: the account must not launch
};
type Prepared =
  | { kind: 'ok'; start: ipc.SupervisorMessage }
  | { kind: 'restart' | 'blocked' | 'terminal'; code: string };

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
      this.#slots.set(account.channelAccountId, {
        ...{ account, scope, log: deps.log.child(scope), state: 'idle', gen: 0, run: null },
        ...{ busy: false, timer: null, restarts: [], step: 0, marking: 0 },
        writes: Promise.resolve(),
      });
    }
  }

  /** Launches the accounts never started; idempotent (a running, waiting or ended one is kept). */
  start(): void {
    for (const slot of this.#slots.values()) if (slot.state === 'idle') void this.#launch(slot);
  }

  state(channelAccountId: string): AccountState | undefined {
    return this.#slots.get(channelAccountId.toLowerCase())?.state;
  }

  /** Stops every child (never a new one), then waits for queued saves and marker writes. */
  stop(): Promise<void> {
    return (this.#stopping ??= (async () => {
      const exits = [...this.#slots.values()].map((slot) => {
        if (slot.timer !== null) this.#scheduler.clearTimeout(slot.timer);
        slot.timer = null;
        if (slot.state === 'waiting' || slot.state === 'idle') slot.state = 'stopped';
        return slot.run && this.#stopChild(slot, slot.run, 'stopped');
      });
      await Promise.all(exits);
      let timer: unknown;
      const deadline = new Promise<true>(
        (r) => (timer = this.#scheduler.setTimeout(() => r(true), STOP_FLUSH_MS)),
      );
      const writes = Promise.all([...this.#slots.values()].map((s) => s.writes));
      const late = await Promise.race([writes.then(() => false), deadline]);
      this.#scheduler.clearTimeout(timer);
      if (late) this.#d.log.error(GATEWAY_LOG.sessionError, { code: 'STOP_FLUSH_TIMEOUT' });
    })());
  }

  async #launch(slot: Slot): Promise<void> {
    if (this.#stopping || slot.run || slot.busy || slot.marking > 0) return;
    slot.busy = true;
    slot.state = 'starting';
    const failed: Prepared = { kind: 'blocked', code: 'SUPERVISOR_PREPARE_FAILED' };
    const prepared = await this.#prepare(slot).catch(() => failed);
    slot.busy = false;
    if (this.#stopping) slot.state = 'stopped';
    else if (prepared.kind === 'ok') this.#spawn(slot, prepared.start);
    else {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: prepared.code });
      this.#ended(slot, prepared.kind, prepared.code, null); // a loaded marker is not rewritten
    }
  }

  /** The `start` message, or why not: retryable IO restarts; a marker, bad state or key does not. */
  async #prepare(slot: Slot): Promise<Prepared> {
    const quota = await this.#d.quota.load(slot.account);
    if (!quota.ok) return { kind: quota.retryable ? 'restart' : 'blocked', code: quota.code };
    const marked = quota.terminal?.reason; // as stored: blocked stays blocked after a reboot
    if (marked) return { kind: marked === 'blocked' ? marked : 'terminal', code: 'MARKED' };
    let credentials;
    try {
      credentials = await this.#d.credentials.load(slot.account);
    } catch (err) {
      const code = err instanceof CredentialStoreError ? err.code : 'CREDENTIALS_IO';
      return { kind: code === 'CREDENTIALS_IO' ? 'restart' : 'blocked', code };
    }
    const { account, scope } = slot;
    const raw = { type: 'start', ...scope, account, credentials, quota: quota.snapshot };
    return { kind: 'ok', start: ipc.parseSupervisorMessage(raw, scope) };
  }

  #spawn(slot: Slot, start: ipc.SupervisorMessage): void {
    let child: SessionChild;
    try {
      child = this.#d.fork(slot.account);
    } catch {
      return this.#ended(slot, 'restart', 'FORK_FAILED', null);
    }
    let end = () => undefined as void;
    const done = new Promise<void>((resolve) => (end = resolve));
    const run: Run = {
      ...{ child, gen: ++slot.gen, startedAt: this.#now(), done, end, verdict: null },
      ...{ takenOver: false, code: undefined, ipcClosed: false, timer: null },
    };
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
    // drained (they may come after `exit`): a takeover or new credentials are never lost that way.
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
      if (code === 'IPC_SCOPE_MISMATCH') this.#stopChild(slot, run, 'blocked');
      return;
    }
    if (m.type === 'quota_request') return void this.#reserve(slot, run, m);
    if (m.type === 'credentials') {
      const save = () => this.#save(slot, m.credentials);
      return void (slot.writes = slot.writes.then(save)); // in order: the newest wins
    }
    if (m.type === 'send_result') return; // nothing is sent yet: the core's send path is j1's
    if (m.type !== 'status') return; // QR notices reach the dev QR page in S0-10i
    const { state, closeCode } = m.status;
    slot.log.info(GATEWAY_LOG.sessionState, { state, closeCode: closeCode ?? undefined });
    run.takenOver ||= state === 'taken_over';
  }

  async #save(slot: Slot, credentials: ZaloCredentials): Promise<void> {
    try {
      await this.#d.credentials.save(slot.account, credentials);
      slot.log.info(GATEWAY_LOG.credentialsSaved);
    } catch (err) {
      const code = err instanceof CredentialStoreError ? err.code : 'CREDENTIALS_IO';
      slot.log.warn(GATEWAY_LOG.credentialsRejected, { code });
    }
  }

  /**
   * Records the call durably at max(at, now) once `at` passed the skew check (#118), then answers.
   * An answer reaching no child (exited, timed out) leaves the reservation stored: an over-count.
   */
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
    if (this.#now() - run.startedAt >= HEALTHY_RUN_MS) slot.step = 0;
    const [kind, mark] = endOf(run, this.#stopping !== null);
    const code = `EXIT_${(mark ?? kind).toUpperCase()}`;
    slot.log.warn(GATEWAY_LOG.childExited, { code });
    this.#ended(slot, kind, code, mark);
    run.end(); // after the marker write is queued: stop() awaits it
  }

  /** What follows a child's end (or a failed start): a backoff restart, or the account rests. */
  #ended(slot: Slot, kind: ExitKind, code: string, mark: TerminalReason | null): void {
    if (kind === 'restart' && !this.#stopping) {
      const now = this.#now();
      slot.restarts = slot.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
      if (slot.restarts.length < MAX_RESTARTS_PER_HOUR) return this.#restartLater(slot, code, now);
      slot.log.error(GATEWAY_LOG.childExited, { code: 'RESTART_BUDGET_EXHAUSTED' });
      [kind, mark] = ['blocked', 'blocked'];
    }
    slot.state = kind === 'restart' ? 'stopped' : kind;
    if (mark !== null) this.#mark(slot, mark);
  }

  /** Persists the end, retried with backoff until stored; the account cannot launch meanwhile. */
  #mark(slot: Slot, reason: TerminalReason): void {
    slot.marking++;
    const write = async () => {
      for (let delay = RESTART_BASE_MS; ; delay = Math.min(delay * 2, RESTART_MAX_MS)) {
        try {
          return await this.#d.quota.markTerminal(slot.account, reason);
        } catch (err) {
          slot.log.error(GATEWAY_LOG.sessionError, { err }); // its type and code only
        }
        await new Promise<void>((r) => void this.#scheduler.setTimeout(() => r(), delay));
      }
    };
    slot.writes = slot.writes.then(write).finally(() => void slot.marking--);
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

  /** Asks `run` to stop: never restarted then (a takeover, exit 64 or 78 still mark it). */
  #stopChild(slot: Slot, run: Run, verdict: 'stopped' | 'blocked'): Promise<void> {
    if (run.code !== undefined) return run.done;
    run.verdict ??= verdict;
    void this.#post(run, { type: 'stop', ...slot.scope }).then(
      (ok) => ok || this.#signal(run, 'SIGTERM'),
    );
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
}

/**
 * A takeover (3000/3003) always ends terminal; then exit 64 (QR declined/expired) and exit 78 or
 * another account's data, over any stop; then a stop asked for; else (1, crash, signal) a restart.
 */
const endOf = (run: Run, stopping: boolean): [ExitKind, TerminalReason | null] =>
  run.takenOver
    ? ['terminal', 'taken_over']
    : run.code === CHILD_EXIT.terminal
      ? ['terminal', 'qr_declined']
      : run.code === CHILD_EXIT.blocked || run.verdict === 'blocked'
        ? ['blocked', 'blocked']
        : [run.verdict ?? (stopping ? 'stopped' : 'restart'), null];
