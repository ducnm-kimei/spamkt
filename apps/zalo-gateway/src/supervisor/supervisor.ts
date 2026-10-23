// The gateway's supervisor (ADR 0001, invariants 5-7): one session child per configured account,
// forked by an injected function (tests: a fake child, never real Zalo). Credentials leave the
// encrypted store only in that child's IPC `start`; new ones are saved when the child reports them.
// A child's exit decides alone what follows for its account: `restart` (1006, probe, crash) after a
// backoff of 10 s doubling to 5 min, at most MAX_RESTARTS_PER_HOUR in a rolling hour, then blocked;
// `terminal` (3000/3003 taken over, QR declined/expired) and `blocked` never restart. A child the
// supervisor asked to stop is never restarted, whatever its exit code (#118). Messages of an
// earlier child generation are ignored. Logs carry codes and scope only, never credentials or QRs.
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
/** ADR 0001: more restarts than this within a rolling hour block the account. */
export const MAX_RESTARTS_PER_HOUR = 10;
export const RESTART_WINDOW_MS = 60 * 60_000;
/** A child asked to stop (or cut off from IPC) drains for its own bound, then gets SIGKILL. */
export const STOP_KILL_MS = DRAIN_MS + 15_000; // + its exit grace (1 s) and a margin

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
export type SessionNotice = Extract<ipc.ChildMessage, { type: 'status' | 'qr' | 'qr_cleared' }>;
export type AccountState = 'starting' | 'running' | 'waiting' | 'terminal' | 'blocked' | 'stopped';

export interface SupervisorDeps {
  accounts: readonly GatewayAccount[];
  fork: (account: GatewayAccount) => SessionChild;
  credentials: Pick<DevCredentialStore, 'load' | 'save'>;
  quota: Pick<DevQuotaStore, 'load' | 'reserve' | 'markTerminal'>;
  log: GatewayLogger;
  /** Status and QR notices for the core and the dev QR page (S0-10i, j1); never logged. */
  onNotice?: (account: GatewayAccount, notice: SessionNotice) => void;
  scheduler?: Scheduler;
  now?: () => number; // monotonic: restart budget, request deadlines
  wallNow?: () => number; // epoch ms: the quota skew check
}

type Outcome = 'recorded' | 'unavailable';
type Run = {
  readonly child: SessionChild;
  readonly gen: number;
  readonly acks: ipc.AnsweredRequests<Outcome>; // a re-delivered quota request: same answer
  readonly reserving: Set<string>;
  verdict: 'stopped' | 'blocked' | null; // the supervisor's own decision, over any exit code
  takenOver: boolean;
  exited: boolean;
  killTimer: unknown;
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
  restarts: number[]; // monotonic times within the rolling hour
  saving: Promise<void>;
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
        ...{ account, scope, log: deps.log.child(scope), state: 'stopped', gen: 0, run: null },
        ...{ busy: false, timer: null, restarts: [], saving: Promise.resolve() },
      });
    }
  }

  start(): void {
    for (const slot of this.#slots.values()) void this.#launch(slot);
  }

  state(channelAccountId: string): AccountState | undefined {
    return this.#slots.get(channelAccountId.toLowerCase())?.state;
  }

  /** Stops every child (no respawn, no new child) and resolves once all have exited. */
  stop(): Promise<void> {
    return (this.#stopping ??= (async () => {
      const exits: Promise<void>[] = [];
      for (const slot of this.#slots.values()) {
        if (slot.timer !== null) this.#scheduler.clearTimeout(slot.timer);
        slot.timer = null;
        if (slot.run) exits.push(this.#stopChild(slot, slot.run, 'stopped'));
        else if (slot.state === 'waiting') slot.state = 'stopped';
      }
      await Promise.all(exits);
    })());
  }

  async #launch(slot: Slot): Promise<void> {
    if (this.#stopping || slot.run || slot.busy) return;
    slot.busy = true;
    slot.state = 'starting';
    let prepared: Prepared;
    try {
      prepared = await this.#prepare(slot);
    } catch {
      prepared = { kind: 'blocked', code: 'SUPERVISOR_PREPARE_FAILED' };
    } finally {
      slot.busy = false;
    }
    if (this.#stopping) slot.state = 'stopped';
    else if (prepared.kind === 'ok') this.#spawn(slot, prepared.start);
    else {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: prepared.code });
      this.#ended(slot, prepared.kind, prepared.code, null); // a loaded marker is not rewritten
    }
  }

  /** The `start` message, or why not: retryable IO restarts; a bad state or key blocks. */
  async #prepare(slot: Slot): Promise<Prepared> {
    const quota = await this.#d.quota.load(slot.account);
    if (!quota.ok) return { kind: quota.retryable ? 'restart' : 'blocked', code: quota.code };
    if (quota.terminal) return { kind: 'terminal', code: 'ACCOUNT_TERMINAL' };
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
      ...{ child, gen: ++slot.gen, done, end, verdict: null, takenOver: false, exited: false },
      acks: new ipc.AnsweredRequests<Outcome>(this.#now),
      reserving: new Set(),
      killTimer: null,
    };
    slot.run = run;
    slot.state = 'running';
    child.on('message', (raw: unknown) => this.#onMessage(slot, run, raw));
    child.on('exit', (code: number | null) => this.#onExit(slot, run, code));
    child.on('disconnect', () => this.#onDisconnect(slot, run));
    child.on('error', () => {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'CHILD_PROCESS_ERROR' });
      if (child.pid === undefined) this.#onExit(slot, run, null); // never spawned: no exit follows
    });
    void this.#post(run, start).then((ok) => ok || this.#signal(run, 'SIGTERM'));
  }

  #onMessage(slot: Slot, run: Run, raw: unknown): void {
    // Generation-bound: a later child exists. The current one's messages count even right after its
    // exit (IPC may deliver them after `exit`): new credentials are never lost that way.
    if (run.gen !== slot.gen) {
      return slot.log.warn(GATEWAY_LOG.ipcRejected, { code: 'IPC_STALE_CHILD' });
    }
    let m: ipc.ChildMessage;
    try {
      m = ipc.parseChildMessage(raw, slot.scope, this.#wall());
    } catch (err) {
      const code = err instanceof ipc.IpcError ? err.code : 'IPC_INVALID';
      slot.log.warn(GATEWAY_LOG.ipcRejected, { code });
      // Another account's data from this child: a fault never served again (no restart).
      if (code === 'IPC_SCOPE_MISMATCH') this.#stopChild(slot, run, 'blocked');
      return;
    }
    if (m.type === 'quota_request') return void this.#reserve(slot, run, m);
    if (m.type === 'credentials') {
      const save = () => this.#save(slot, m.credentials);
      return void (slot.saving = slot.saving.then(save)); // in order: the newest wins
    }
    // The supervisor sends nothing yet (the core's send path comes with j1): no result is awaited.
    if (m.type === 'send_result')
      return slot.log.warn(GATEWAY_LOG.ipcRejected, { code: 'IPC_UNCORRELATED' });
    if (m.type === 'status') {
      const { state, closeCode } = m.status;
      slot.log.info(GATEWAY_LOG.sessionState, { state, closeCode: closeCode ?? undefined });
      run.takenOver ||= state === 'taken_over';
    }
    void Promise.try(() => this.#d.onNotice?.(slot.account, m)).catch(() =>
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'NOTICE_HANDLER_FAILED' }),
    );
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
   * Records the call durably, then answers. The time recorded is max(at, now) once `at` passed
   * the skew check (#118): no slot expires before the call. An answer that reaches no child (it
   * exited, or timed out on its side) leaves the reservation stored: an over-count, never a miss.
   */
  async #reserve(slot: Slot, run: Run, m: ipc.QuotaRequest): Promise<void> {
    const ack = (outcome: Outcome) => {
      if (slot.run !== run) return; // the child is gone: nothing to answer
      const { requestId, kind } = m;
      void this.#post(run, { type: 'quota_ack', ...slot.scope, requestId, kind, outcome });
    };
    if (run.exited) return; // nothing to answer, nothing reserved
    const answered = run.acks.get(m.requestId);
    if (answered) return ack(answered);
    if (run.reserving.has(m.requestId)) {
      return slot.log.warn(GATEWAY_LOG.ipcRejected, { code: 'IPC_DUPLICATE_REQUEST' });
    }
    run.reserving.add(m.requestId);
    const now = ipc.reservationTime(m, this.#wall());
    const result =
      now === null
        ? ({ outcome: 'unavailable', code: 'QUOTA_CLOCK_SKEW' } as const)
        : await this.#d.quota.reserve(slot.account, m.kind, Math.max(m.at, now)); // never rejects
    const warn = (code: string) => slot.log.warn(GATEWAY_LOG.sessionError, { code });
    if (result.outcome === 'unavailable') warn(result.code);
    else if (result.overCeiling) warn('QUOTA_OVER_CEILING'); // recorded all the same (h1)
    run.reserving.delete(m.requestId);
    run.acks.set(m.requestId, result.outcome);
    ack(result.outcome);
  }

  #onDisconnect(slot: Slot, run: Run): void {
    if (run.exited) return;
    slot.log.warn(GATEWAY_LOG.sessionError, { code: 'IPC_DISCONNECTED' });
    this.#armKill(run); // it stops itself without IPC (child.ts); if not, SIGKILL
  }

  #onExit(slot: Slot, run: Run, code: number | null): void {
    if (run.exited) return;
    run.exited = true;
    if (run.killTimer !== null) this.#scheduler.clearTimeout(run.killTimer);
    run.end();
    if (slot.run !== run) return;
    slot.run = null;
    const kind = run.verdict ?? (this.#stopping ? 'stopped' : exitKind(code));
    slot.log.warn(GATEWAY_LOG.childExited, { code: `EXIT_${kind.toUpperCase()}` });
    const reason: TerminalReason | null =
      kind === 'terminal' ? (run.takenOver ? 'taken_over' : 'qr_declined') : null;
    this.#ended(slot, kind, `EXIT_${kind.toUpperCase()}`, reason);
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
    if (mark === null) return;
    // Persisted: a supervisor restart does not resume it either; in memory it never restarts anyway.
    this.#d.quota.markTerminal(slot.account, mark).catch((err: unknown) => {
      slot.log.error(GATEWAY_LOG.sessionError, { err }); // its type and code only
    });
  }

  #restartLater(slot: Slot, code: string, now: number): void {
    slot.restarts.push(now);
    const attempt = slot.restarts.length;
    const delay = Math.min(RESTART_BASE_MS * 2 ** (attempt - 1), RESTART_MAX_MS);
    slot.state = 'waiting';
    slot.log.info(GATEWAY_LOG.childRestartScheduled, { code, attempt, durationMs: delay });
    slot.timer = this.#scheduler.setTimeout(() => {
      slot.timer = null;
      void this.#launch(slot);
    }, delay);
  }

  /** Asks `run` to stop; its exit (resolving the result) is then never a restart. */
  #stopChild(slot: Slot, run: Run, verdict: 'stopped' | 'blocked'): Promise<void> {
    if (run.exited) return run.done;
    run.verdict ??= verdict;
    void this.#post(run, { type: 'stop', ...slot.scope }).then(
      (ok) => ok || this.#signal(run, 'SIGTERM'),
    );
    this.#armKill(run);
    return run.done;
  }

  #armKill(run: Run): void {
    run.killTimer ??= this.#scheduler.setTimeout(() => this.#signal(run, 'SIGKILL'), STOP_KILL_MS);
  }

  #signal(run: Run, signal: NodeJS.Signals): void {
    if (!run.exited) run.child.kill(signal);
  }

  /** True once handed to the IPC channel; false when the child is gone or the write failed. */
  #post(run: Run, message: ipc.SupervisorMessage): Promise<boolean> {
    if (run.exited || !run.child.connected) return Promise.resolve(false);
    return new Promise((resolve) => {
      try {
        run.child.send(message, (error) => resolve(error === null || error === undefined));
      } catch {
        resolve(false);
      }
    });
  }
}

/** 1, a crash, a signal, or an exit 0 nobody asked for: restart. */
const exitKind = (code: number | null): ExitKind =>
  code === CHILD_EXIT.terminal ? 'terminal' : code === CHILD_EXIT.blocked ? 'blocked' : 'restart';
