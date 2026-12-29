// The gateway's supervisor (ADR 0001, invariants 5-7): one child per account (injected fork);
// credentials leave the encrypted store only in the IPC `start`. A child's end is decided once its
// IPC is drained, by the highest verdict (ORDER, even one raised later); a restart concerns that
// account only, 10 s doubling to 5 min, at most 10 crashes a rolling hour. Persisted: a takeover,
// another terminal end, a scope fault, an exhausted budget; account_mismatch and config/key/state
// faults stay in memory (the quota store does not accept account_mismatch).
// session()/lookup() (S11-01b): a phone lookup is bound to one authenticated-session generation,
// retired on stop, disconnect, child replacement and identity change.
// view() and send() serve the dev server (S0-10i1; the core, j1): the last status and the current QR
// (in memory only, cleared on scan/decline/expiry/connect/exit), sends to the current child only.
// S2-21a: an end the account stream does not show yet (no streamed final status from the child: a
// SIGKILL, an OOM, a start that never opened Redis; or the supervisor's own verdict: an exhausted
// budget, a failed prepare, a stored marker) goes to the stream through `status`, at a wall-clock
// instant after every status seen for the account (the core keeps only a later `at`).
import {
  sessionStatusSchema,
  type PhoneLookupRequest,
  type PhoneLookupResult,
  type SendCommand,
  type SendResult,
  type SessionState,
  type SessionStatus,
  type ZaloProfileAnswer,
  ZALO_LOOKUP_WAIT_MS,
  ZALO_PROFILE_WAIT_MS,
} from '@spamkt/shared';
import { v5 as uuidv5 } from 'uuid';
import { failed, type ResultKey, type VerificationSend } from '../channel/send-queue.js';
import { DEFAULT_SEND_LIMITS } from '../channel/send-limits.js';
import { GatewayDbError, type ListedAccount } from '../db/gateway-db.js';
import type { GatewayAccount } from '../config.js';
import { GATEWAY_LOG, type GatewayLogger, type GatewayLogMessage } from '../logger.js';
import { DbCredentialError } from '../session/db-credentials.js';
import type { ZaloCredentials } from '../session/credentials-schema.js';
import { CredentialStoreError, type DevCredentialStore } from '../session/credentials.js';
import * as ipc from '../session/ipc.js';
import { systemScheduler, type Scheduler } from '../session/lifecycle.js';
import { CHILD_EXIT, type ExitKind, SHUTDOWN_TIMEOUT_MS as DRAIN_MS } from '../session/worker.js';
import type { QrStore } from './qr-store.js';
import { type DevQuotaStore, isRetryable, type TerminalReason } from './quota-store.js';

export const RESTART_BASE_MS = 10_000;
export const RESTART_MAX_MS = 5 * 60_000;
export const MAX_RESTARTS_PER_HOUR = 10; // ADR 0001: more crashes in a rolling hour block
export const HEALTHY_RUN_MS = 10 * 60_000; // a healthy run: the next wait is 10 s again
export const STOP_KILL_MS = DRAIN_MS + 15_000; // the child's drain, exit grace, margin: SIGKILL
export const IPC_SETTLE_MS = 2_000; // after `exit`, the last IPC messages may still come
export const STOP_FLUSH_MS = 30_000; // stop()'s bound past the kill, then on pending writes
// A send's result wait; past it `unknown`, though the child may still send it: a `manual` send has
// no queue-wait bound (send-queue.ts). The core's send path (j1, #118) decides the real bound.
export const SEND_RESULT_MS = 120_000;
// The child may queue for maxWaitMs, reserve quota for sendTimeoutMs, then call Zalo for 10 s.
// Keep its IPC request open for all three budgets plus delivery time, so a valid result is taken.
export const PROFILE_RESULT_MS =
  DEFAULT_SEND_LIMITS.maxWaitMs + DEFAULT_SEND_LIMITS.sendTimeoutMs + ZALO_PROFILE_WAIT_MS + 5_000;
export const CONTACTS_RESULT_MS = 22 * 60_000;
/** Above the child's 60 s SDK deadline plus the durable ingress write of up to 200 messages. */
export const GROUP_HISTORY_RESULT_MS = 3 * 60_000;
/** Phone confirmation (up to 2 min) plus the transfer. */
export type SyncProgressMessage = Extract<ipc.ChildMessage, { type: 'sync_progress' }>;
export const SYNC_MESSAGES_RESULT_MS = 2 * 60 * 60_000; // thousands of chats, one request at a time
export const MAX_SEND_ATTEMPT = 10; // the highest `attempt` of send(); the dev server stays below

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
type Qr = Readonly<Pick<Extract<ipc.ChildMessage, { type: 'qr' }>, 'image' | 'expiresAt'>>;
/** An account as the dev server sees it: never credentials; the QR only while unexpired. */
export interface AccountView {
  readonly state: AccountState;
  readonly session: Pick<SessionStatus, 'state' | 'reason'> | null; // the child's last status
  readonly qr: Qr | null;
}

export interface SupervisorDeps {
  accounts: readonly GatewayAccount[];
  fork: (account: GatewayAccount) => SessionChild;
  credentials: Pick<DevCredentialStore, 'load'> & {
    save(
      scope: ipc.IpcScope,
      credentials: ZaloCredentials,
      identity: { selfUid: string; displayName: string | null },
    ): Promise<void>;
    selfUid?: (scope: ipc.IpcScope) => string | null;
  };
  quota: Pick<DevQuotaStore, 'load' | 'reserve' | 'markTerminal'> &
    Partial<Pick<DevQuotaStore, 'clearTerminal'>>;
  qr?: Pick<QrStore, 'put' | 'clear'>;
  clearSession?: (scope: ipc.IpcScope) => Promise<void>;
  log: GatewayLogger;
  scheduler?: Scheduler;
  now?: () => number; // monotonic: restart budget and backoff
  wallNow?: () => number; // epoch ms: the quota skew check
  /** Appends a supervisor-made status to the account's stream for the core (S2-21a). */
  status?: (account: GatewayAccount, status: SessionStatus) => Promise<void>;
  /** A send's result after its wait ended (`unknown` given): its msgId for the row (j1). */
  onLateResult?: (account: GatewayAccount, requestId: string, result: SendResult) => void;
  onConnected?: (scope: ipc.IpcScope) => unknown;
  onStopped?: (scope: ipc.IpcScope) => unknown;
  /** The account's authenticated session was retired (synchronous: caches drop its data). */
  onInvalidated?: (scope: ipc.IpcScope) => void;
}

/** Verdicts from low to high, whatever their order of arrival: the highest wins; none restarts. */
const ORDER =
  'stopped unknown_terminal qr_declined account_mismatch config taken_over blocked'.split(' ');
type Verdict = TerminalReason | 'stopped' | 'config' | 'account_mismatch'; // `config`: a 78 blocked in memory only
const kindOf = (v: Verdict): ExitKind =>
  v === 'stopped' ? v : v === 'config' || v === 'blocked' ? 'blocked' : 'terminal';
const markOf = (v: Verdict) =>
  v === 'stopped' || v === 'config' || v === 'account_mismatch' ? null : v;
class Run {
  verdict: Verdict | null = null;
  code: number | null | undefined = undefined; // undefined: not exited; null: a signal
  ipcClosed = false;
  finished = false; // its end was decided (a later verdict still applies, see #raise)
  reasons = new Set<string>(); // status reasons seen (exit 64 and 78 are told apart by them)
  timer: unknown = null; // SIGKILL before the exit, the IPC settle wait after it
  readonly done = Promise.withResolvers<void>();
  child!: SessionChild;
  gen = 0; // the slot's generation when forked
  startedAt = 0; // monotonic
  readonly sends = new Set<string>(); // its open send requests: dropped (`unknown`) at its end
  readonly profiles = new Set<string>(); // profile/contact reads: dropped, no data kept, at its exit
  readonly lookups = new Set<string>(); // phone lookups: dropped when the session is retired
}
class Slot {
  forceQr = false;
  state: AccountState = 'idle';
  gen = 0;
  run: Run | null = null;
  launching: Promise<void> | null = null; // a launch preparing (stores read)
  timer: unknown = null; // the scheduled restart
  restarts: number[] = []; // monotonic times of crashes within the rolling hour (the budget)
  step = 0; // the backoff exponent, reset after a healthy run
  draining = false; // prevents relaunch until the previous child and writes have settled
  writes = Promise.resolve(); // saves, reservations, marker writes, in order; never rejects
  wake: (() => void) | null = null; // ends a marker retry's wait (stop: one final attempt)
  session: AccountView['session'] = null;
  streamed: SessionState | null = null; // the last state the account stream got, as far as known
  lastAt = 0; // epoch ms of the latest status seen or written: ours come strictly after it
  qr: Qr | null = null;
  auth = 0; // the authenticated-session generation, unique across accounts and slots
  selfUid: string | null = null; // the last login identity seen
  pending!: ipc.PendingRequests; // its own send requests: one stuck account never fills another's
  readonly inflight = new Map<string, Promise<SendResult>>(); // by requestId: a repeat joins it
  scope!: ipc.IpcScope;
  log!: GatewayLogger;
  constructor(readonly account: GatewayAccount) {}
}
type Prepared =
  { start: ipc.SupervisorMessage } | { kind: 'restart' | Resting; code: string; reason?: string };

export class Supervisor {
  readonly #d: SupervisorDeps;
  readonly #slots = new Map<string, Slot>();
  readonly #scheduler: Scheduler;
  readonly #now: () => number;
  readonly #wall: () => number;
  #reconciling = Promise.resolve();
  #listed = new Map<string, ListedAccount>();
  #generation = 0;
  readonly #syncProgress = new Map<string, (progress: SyncProgressMessage) => void>();
  readonly #rescans = new Map<string, Promise<void>>();
  #stopping: Promise<{ timedOut: boolean }> | null = null;

  constructor(deps: SupervisorDeps) {
    this.#d = deps;
    this.#scheduler = deps.scheduler ?? systemScheduler;
    this.#now = deps.now ?? (() => performance.now());
    this.#wall = deps.wallNow ?? Date.now;
    for (const account of deps.accounts) this.#add(account);
  }

  #add(account: GatewayAccount): Slot {
    const scope = { tenantId: account.tenantId, channelAccountId: account.channelAccountId };
    const pending = new ipc.PendingRequests(this.#now, this.#scheduler);
    const slot = Object.assign(new Slot(account), {
      scope,
      pending,
      log: this.#d.log.child(scope),
    });
    this.#slots.set(account.channelAccountId, slot);
    return slot;
  }

  /** Serialize changes, including child drain and queued writes, before reusing or deleting a slot. */
  reconcile(listed: readonly ListedAccount[]): Promise<void> {
    const work = async () => {
      if (this.#stopping) return;
      const desired = new Map(listed.map((account) => [account.channelAccountId, account]));
      this.#listed = desired;
      const ids = new Set([...this.#slots.keys(), ...desired.keys()]);
      await Promise.all(
        [...ids].map(async (id) => {
          if (this.#stopping) return;
          const account = desired.get(id);
          let slot = this.#slots.get(id);
          if (!account) {
            if (slot && (await this.#rest(slot)) && !this.#stopping) this.#slots.delete(id);
            return;
          }
          const { tenantId, channelAccountId, desiredState } = account;
          if (slot && slot.account.tenantId !== tenantId) {
            this.#listed.delete(id); // a conflicting listing must never authorize rescan
            this.#d.log.warn(GATEWAY_LOG.reconcile, { code: 'ACCOUNT_SCOPE_CONFLICT' });
            return;
          }
          slot ??= this.#add({ tenantId, channelAccountId, kind: 'zalo_personal' });
          if (desiredState === 'stopped' || slot.draining) {
            if (!(await this.#rest(slot))) return;
          }
          if (desiredState === 'running' && (slot.state === 'idle' || slot.state === 'stopped'))
            await this.#launch(slot);
        }),
      );
    };
    const next = this.#reconciling.then(work);
    this.#reconciling = next.catch(() => undefined);
    return next;
  }

  listed(id: string): Pick<ListedAccount, 'tenantId' | 'desiredState'> | undefined {
    const account = this.#listed.get(id.toLowerCase());
    return account && { tenantId: account.tenantId, desiredState: account.desiredState };
  }
  rescan(id: string): Promise<void> {
    id = id.toLowerCase();
    const pending = this.#rescans.get(id);
    if (pending) return pending;
    const work = this.#reconciling.then(async () => {
      const slot = this.#slots.get(id);
      if (!slot || this.#stopping) return;
      if (!(await this.#rescanAllowed(slot))) return;
      if (!this.#d.clearSession || !this.#d.quota.clearTerminal)
        throw new Error('RESCAN_UNAVAILABLE');
      if (!(await this.#rest(slot)) || this.#stopping) return;
      if (!(await this.#rescanAllowed(slot))) return; // drain can raise an IPC scope block
      await this.#d.clearSession(slot.scope);
      await this.#d.quota.clearTerminal(slot.account);
      this.#clearQr(slot);
      await slot.writes;
      if (this.#stopping) return;
      slot.restarts = [];
      slot.step = 0;
      slot.forceQr = true;
      await this.#launch(slot);
    });
    this.#rescans.set(id, work);
    this.#reconciling = work.catch(() => undefined);
    void work.then(
      () => this.#rescans.delete(id),
      () => this.#rescans.delete(id),
    );
    return work;
  }
  async #rescanAllowed(slot: Slot): Promise<boolean> {
    const quota = await this.#d.quota.load(slot.account);
    if (slot.state !== 'blocked' && quota.ok && quota.terminal?.reason !== 'blocked') return true;
    slot.log.warn(GATEWAY_LOG.reconcile, { code: 'RESCAN_BLOCKED' });
    return false;
  }
  #clearQr(slot: Slot): void {
    slot.qr = null;
    this.#qrWrite(slot, () => this.#d.qr!.clear(slot.scope));
  }
  #qrWrite(slot: Slot, write: () => Promise<void>): void {
    if (this.#d.qr)
      this.#queue(slot, () =>
        Promise.try(write).catch(() => {
          slot.log.warn(GATEWAY_LOG.sessionError, { code: 'QR_STORE_FAILED' });
        }),
      );
  }
  async #rest(slot: Slot): Promise<boolean> {
    slot.draining = true;
    this.#invalidate(slot);
    slot.wake?.();
    this.#scheduler.clearTimeout(slot.timer);
    slot.timer = null;
    if (slot.state !== 'terminal' && slot.state !== 'blocked' && !slot.run) slot.state = 'stopped';
    const gone = await this.#within(
      Promise.resolve(slot.run ? this.#stopChild(slot, slot.run, 'stopped') : slot.launching),
      STOP_KILL_MS + STOP_FLUSH_MS,
    );
    slot.wake?.();
    this.#clearQr(slot);
    const flushed = await this.#within(slot.writes, STOP_FLUSH_MS);
    if (!gone || !flushed) {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'RECONCILE_DRAIN_TIMEOUT' });
      return false; // retain the slot: never overlap its old child or queued writes with a new run
    }
    slot.draining = false;
    return true;
  }

  /** Launches the accounts never started; idempotent (a running, waiting or ended one is kept). */
  start(): void {
    for (const slot of this.#slots.values()) if (slot.state === 'idle') void this.#launch(slot);
  }

  state(channelAccountId: string): AccountState | undefined {
    return this.#slots.get(channelAccountId.toLowerCase())?.state;
  }

  view(channelAccountId: string): AccountView | undefined {
    const slot = this.#slots.get(channelAccountId.toLowerCase());
    if (slot?.qr && !(Date.parse(slot.qr.expiresAt) > this.#wall())) this.#clearQr(slot);
    return slot && { state: slot.state, session: slot.session, qr: slot.qr };
  }

  /**
   * Posts `command` to its account's current child (whose queue rate-limits it, invariant 6) and
   * resolves with its result, never rejects: not running or the post provably never left
   * (child.send threw; the id stays usable), `not_connected`; no result in time, a failed delivery,
   * the child's end or an id that timed out, `unknown`; the same id in flight: that call's result.
   * requestId: the externalMessageId, for `attempt` 1..MAX_SEND_ATTEMPT a UUID derived from it (a
   * re-sent one: the child's stored answer); any other `attempt`: `invalid_command`, unposted.
   */
  async send(command: SendCommand, attempt = 0): Promise<SendResult> {
    const slot = this.#slots.get(command.channelAccountId.toLowerCase());
    const run = slot?.run;
    if (!slot || !run || run.code !== undefined || this.#stopping || !run.child.connected) {
      return failed(command, 'not_connected', true);
    }
    if (!Number.isInteger(attempt) || attempt < 0 || attempt > MAX_SEND_ATTEMPT) {
      return failed(command, 'invalid_command', false);
    }
    const id = command.externalMessageId.toLowerCase();
    const requestId = attempt === 0 ? id : uuidv5(String(attempt), id);
    const joined = slot.inflight.get(requestId);
    if (joined) return joined;
    const result = this.#postSend(
      slot,
      run,
      { type: 'send', ...slot.scope, requestId, command },
      command,
      requestId,
    );
    slot.inflight.set(requestId, result);
    void result.finally(() => slot.inflight.delete(requestId));
    return result;
  }

  /**
   * Posts one portal verification code (S11-04b) to its account's current child and resolves with
   * the child's `SendResult` keyed by `requestId` (the code id); never rejects. Same outcomes as
   * `send` (no run `not_connected`, no answer in time `unknown`), but no inflight join: a repeated
   * requestId is `unknown`, never a second post. The code and uid only travel in the IPC message.
   */
  async sendVerification(v: VerificationSend): Promise<SendResult> {
    const rid = v.requestId.toLowerCase();
    const ids: ResultKey = {
      tenantId: v.tenantId,
      channelAccountId: v.channelAccountId,
      externalMessageId: rid,
    };
    const slot = this.#slots.get(v.channelAccountId.toLowerCase());
    const run = slot?.run;
    if (!slot || !run || run.code !== undefined || this.#stopping || !run.child.connected) {
      return failed(ids, 'not_connected', true);
    }
    return this.#postSend(
      slot,
      run,
      { type: 'verify_send', ...slot.scope, requestId: rid, uid: v.uid, code: v.code },
      ids,
      rid,
    );
  }

  async #postSend(slot: Slot, run: Run, raw: unknown, ids: ResultKey, requestId: string) {
    const id = ids.externalMessageId.toLowerCase();
    const unknown = failed(ids, 'unknown', false);
    const awaited = { type: 'send_result', externalMessageId: id } as const;
    let message: ipc.SupervisorMessage;
    let wait: ReturnType<ipc.PendingRequests['wait']>;
    try {
      message = ipc.parseSupervisorMessage(raw, slot.scope); // another account's: refused
      wait = slot.pending.wait(awaited, SEND_RESULT_MS, requestId);
    } catch (err) {
      const code = err instanceof ipc.IpcError ? err.code : 'IPC_INVALID';
      if (code === 'IPC_TOO_MANY_PENDING') return failed(ids, 'temporary', true);
      return code === 'IPC_DUPLICATE_REQUEST' ? unknown : failed(ids, 'invalid_command', false);
    }
    run.sends.add(wait.id);
    let unsent = false;
    try {
      run.child.send(message, (error) => void (error && slot.pending.drop(wait.id))); // delivery?
    } catch {
      unsent = slot.pending.forget(wait.id); // never queued: no late marker, the id stays usable
    }
    const result = await wait.reply.then(
      (r) => (r.type === 'send_result' ? r.result : unknown),
      () => (unsent ? failed(ids, 'not_connected', true) : unknown),
    );
    run.sends.delete(wait.id); // settled or timed out: its outcome is final for the caller
    return result;
  }

  async profile(accountId: string, uid: string | string[]): Promise<ZaloProfileAnswer> {
    const slot = this.#slots.get(accountId.toLowerCase());
    const run = slot?.run;
    if (
      !slot ||
      !run ||
      run.code !== undefined ||
      run.verdict ||
      slot.draining ||
      this.#stopping ||
      !run.child.connected
    )
      return { status: 'error', code: 'not_connected' };
    let wait: ReturnType<ipc.PendingRequests['wait']> | undefined;
    try {
      wait = slot.pending.wait({ type: 'profile_result' }, PROFILE_RESULT_MS);
      const message = ipc.parseSupervisorMessage(
        { type: 'profile_request', ...slot.scope, requestId: wait.id, uid },
        slot.scope,
      );
      run.profiles.add(wait.id);
      const id = wait.id;
      try {
        run.child.send(message, (error) => void (error && slot.pending.drop(id)));
      } catch {
        slot.pending.forget(id);
      }
      const result = await wait.reply;
      return result.type === 'profile_result'
        ? result.reply
        : { status: 'error', code: 'unavailable' };
    } catch (err) {
      return {
        status: 'error',
        code: err instanceof ipc.IpcError && err.code === 'IPC_TIMEOUT' ? 'timeout' : 'unavailable',
      };
    } finally {
      if (wait) {
        slot.pending.forget(wait.id);
        run.profiles.delete(wait.id);
      }
    }
  }

  /** The account's live authenticated session, which a lookup and its cache bind to. */
  session(accountId: string): { tenantId: string; generation: number } | null {
    const slot = this.#slots.get(accountId.toLowerCase());
    const run = slot?.run;
    if (
      !slot ||
      !run ||
      run.code !== undefined ||
      run.verdict ||
      slot.draining ||
      this.#stopping ||
      !run.child.connected ||
      slot.session?.state !== 'connected'
    )
      return null;
    return { tenantId: slot.account.tenantId.toLowerCase(), generation: slot.auth };
  }

  /**
   * S11-01b: asks the current child, within `notAfter` and at most ZALO_LOOKUP_WAIT_MS; never
   * rejects. A session retired before the answer gives `not_connected`, whatever the child says.
   */
  async lookup(
    request: PhoneLookupRequest,
    generation: number,
    notAfter: number,
  ): Promise<PhoneLookupResult> {
    const gone: PhoneLookupResult = { ...request, status: 'not_connected' };
    const failure = (reason: 'timeout' | 'provider_error'): PhoneLookupResult => ({
      ...request,
      status: 'failed',
      reason,
    });
    const slot = this.#slots.get(request.channelAccountId.toLowerCase());
    const run = slot?.run;
    const live = this.session(request.channelAccountId);
    if (
      !slot ||
      !run ||
      live?.generation !== generation ||
      live.tenantId !== request.tenantId.toLowerCase()
    )
      return gone;
    const now = this.#wall();
    const left = Math.min(notAfter - now, ZALO_LOOKUP_WAIT_MS);
    if (left <= 0) return failure('timeout');
    let wait: ReturnType<ipc.PendingRequests['wait']> | undefined;
    try {
      const { phone } = request;
      wait = slot.pending.wait({ type: 'lookup_result', generation, phone }, left);
      const id = wait.id;
      const raw = { type: 'lookup_request', ...slot.scope, requestId: id, phone, generation };
      const message = ipc.parseSupervisorMessage({ ...raw, notAfter: now + left }, slot.scope);
      run.lookups.add(id);
      try {
        run.child.send(message, (error) => void (error && slot.pending.drop(id)));
      } catch {
        slot.pending.forget(id);
      }
      const reply = await wait.reply;
      if (slot.auth !== generation || reply.type !== 'lookup_result') return gone;
      // The reply's scope is the child's own (checked); echo the caller's binding.
      const { tenantId, channelAccountId } = request;
      return { ...reply.result, tenantId, channelAccountId, phone };
    } catch (err) {
      const code = err instanceof ipc.IpcError ? err.code : null;
      if (slot.auth !== generation || code === 'IPC_DROPPED') return gone;
      if (code === 'IPC_TOO_MANY_PENDING') return { ...request, status: 'rate_limited' };
      return failure(code === 'IPC_TIMEOUT' ? 'timeout' : 'provider_error');
    } finally {
      if (wait) {
        slot.pending.forget(wait.id);
        run.lookups.delete(wait.id);
      }
    }
  }

  async contacts(scope: ipc.IpcScope): Promise<ipc.ContactsResult> {
    const slot = this.#slots.get(scope.channelAccountId.toLowerCase());
    const run = slot?.run;
    if (
      !slot ||
      !run ||
      slot.scope.tenantId.toLowerCase() !== scope.tenantId.toLowerCase() ||
      run.code !== undefined ||
      run.verdict ||
      slot.draining ||
      this.#stopping ||
      !run.child.connected
    )
      return { ok: false, code: 'not_connected' };
    let wait: ReturnType<ipc.PendingRequests['wait']> | undefined;
    try {
      wait = slot.pending.wait({ type: 'contacts_result' }, CONTACTS_RESULT_MS);
      const message = ipc.parseSupervisorMessage(
        { type: 'contacts_sync', ...slot.scope, requestId: wait.id },
        slot.scope,
      );
      run.profiles.add(wait.id);
      const id = wait.id;
      try {
        run.child.send(message, (error) => void (error && slot.pending.drop(id)));
      } catch {
        slot.pending.forget(id);
      }
      const result = await wait.reply;
      return result.type === 'contacts_result'
        ? result.result
        : { ok: false, code: 'contacts_failed' };
    } catch {
      return { ok: false, code: 'contacts_failed' };
    } finally {
      if (wait) {
        slot.pending.forget(wait.id);
        run.profiles.delete(wait.id);
      }
    }
  }

  /** S15-15d: one group's history pulled by the child through its durable ingress (count only). */
  async groupHistory(scope: ipc.IpcScope, groupId: string): Promise<ipc.GroupHistoryResult> {
    const slot = this.#slots.get(scope.channelAccountId.toLowerCase());
    const run = slot?.run;
    if (
      !slot ||
      !run ||
      slot.scope.tenantId.toLowerCase() !== scope.tenantId.toLowerCase() ||
      run.code !== undefined ||
      run.verdict ||
      slot.draining ||
      this.#stopping ||
      !run.child.connected
    )
      return { ok: false, code: 'not_connected' };
    let wait: ReturnType<ipc.PendingRequests['wait']> | undefined;
    try {
      wait = slot.pending.wait({ type: 'group_history_result' }, GROUP_HISTORY_RESULT_MS);
      const message = ipc.parseSupervisorMessage(
        { type: 'group_history', ...slot.scope, requestId: wait.id, groupId },
        slot.scope,
      );
      run.profiles.add(wait.id);
      const id = wait.id;
      try {
        run.child.send(message, (error) => void (error && slot.pending.drop(id)));
      } catch {
        slot.pending.forget(id);
      }
      const result = await wait.reply;
      return result.type === 'group_history_result'
        ? result.result
        : { ok: false, code: 'group_history_failed' };
    } catch {
      return { ok: false, code: 'group_history_failed' };
    } finally {
      if (wait) {
        slot.pending.forget(wait.id);
        run.profiles.delete(wait.id);
      }
    }
  }

  /** One phone sync (zca `syncMessages`) in the child; counts only. */
  async syncMessages(
    scope: ipc.IpcScope,
    days: number,
    ingest: boolean,
    resume: {
      skip?: readonly string[];
      onProgress?: (progress: SyncProgressMessage) => void;
    } = {},
  ): Promise<ipc.SyncMessagesResult> {
    const slot = this.#slots.get(scope.channelAccountId.toLowerCase());
    const run = slot?.run;
    if (
      !slot ||
      !run ||
      slot.scope.tenantId.toLowerCase() !== scope.tenantId.toLowerCase() ||
      run.code !== undefined ||
      run.verdict ||
      slot.draining ||
      this.#stopping ||
      !run.child.connected
    )
      return { ok: false, code: 'not_connected' };
    let wait: ReturnType<ipc.PendingRequests['wait']> | undefined;
    try {
      wait = slot.pending.wait({ type: 'sync_messages_result' }, SYNC_MESSAGES_RESULT_MS);
      const message = ipc.parseSupervisorMessage(
        {
          type: 'sync_messages',
          ...slot.scope,
          requestId: wait.id,
          days,
          ingest,
          ...(resume.skip?.length ? { skip: [...resume.skip] } : {}),
        },
        slot.scope,
      );
      run.profiles.add(wait.id);
      const id = wait.id;
      if (resume.onProgress) this.#syncProgress.set(id, resume.onProgress);
      try {
        run.child.send(message, (error) => void (error && slot.pending.drop(id)));
      } catch {
        slot.pending.forget(id);
      }
      const result = await wait.reply;
      return result.type === 'sync_messages_result'
        ? result.result
        : { ok: false, code: 'sync_messages_failed' };
    } catch {
      return { ok: false, code: 'sync_messages_failed' };
    } finally {
      if (wait) {
        slot.pending.forget(wait.id);
        run.profiles.delete(wait.id);
        this.#syncProgress.delete(wait.id);
      }
    }
  }

  /**
   * Stops every child and launch (bounded), then the queued writes (a retry: one last try).
   * `timedOut`: a child outlived its kill bound or the writes their flush bound (STOP_TIMEOUT).
   */
  stop(): Promise<{ timedOut: boolean }> {
    return (this.#stopping ??= (async () => {
      const slots = [...this.#slots.values()];
      for (const slot of slots) this.#invalidate(slot);
      for (const slot of slots) this.#clearQr(slot);
      const exits = slots.map((slot) => {
        this.#scheduler.clearTimeout(slot.timer);
        slot.timer = null;
        if (slot.state === 'waiting' || slot.state === 'idle') slot.state = 'stopped';
        return slot.run ? this.#stopChild(slot, slot.run, 'stopped') : slot.launching;
      });
      const gone = await this.#within(Promise.all(exits), STOP_KILL_MS + STOP_FLUSH_MS);
      for (const slot of slots) slot.wake?.();
      const flushed = await this.#within(Promise.all(slots.map((s) => s.writes)), STOP_FLUSH_MS);
      if (!gone || !flushed) this.#d.log.error(GATEWAY_LOG.sessionError, { code: 'STOP_TIMEOUT' });
      return { timedOut: !gone || !flushed };
    })());
  }

  #launch(slot: Slot): Promise<void> {
    if (this.#stopping || slot.run || slot.launching) return Promise.resolve();
    slot.state = 'starting';
    return (slot.launching = this.#prepare(slot)
      .catch((): Prepared => ({ kind: 'blocked', code: 'SUPERVISOR_PREPARE_FAILED' }))
      .then((prepared) => {
        slot.launching = null;
        if (slot.draining) {
          slot.state = 'stopped';
          return;
        }
        if (slot.state !== 'starting') return; // a late verdict ended the account meanwhile
        if ('start' in prepared)
          return this.#stopping ? void (slot.state = 'stopped') : this.#spawn(slot, prepared.start);
        slot.log.warn(GATEWAY_LOG.sessionError, { code: prepared.code });
        const reason = prepared.reason ?? prepared.code.toLowerCase();
        this.#ended(slot, prepared.kind, prepared.code, null, false, reason); // IO: no budget
      }));
  }

  /** The `start` message, or why not: retryable IO restarts; a marker, bad state or key does not. */
  async #prepare(slot: Slot): Promise<Prepared> {
    const quota = await this.#d.quota.load(slot.account);
    if (!quota.ok) return { kind: quota.retryable ? 'restart' : 'blocked', code: quota.code };
    const marked = quota.terminal?.reason; // as stored: blocked stays blocked after a reboot
    if (marked)
      return { kind: marked === 'blocked' ? marked : 'terminal', code: 'MARKED', reason: marked };
    const credentials = slot.forceQr
      ? null
      : await this.#d.credentials.load(slot.account).catch((err: unknown) => {
          const code =
            err instanceof CredentialStoreError || err instanceof GatewayDbError
              ? err.code
              : 'CREDENTIALS_IO';
          return {
            kind: code === 'CREDENTIALS_IO' || code === 'DB_FAILED' ? 'restart' : 'blocked',
            code,
          } as const;
        });
    if (credentials && 'kind' in credentials) return credentials;
    const { scope } = slot;
    const selfUid = this.#d.credentials.selfUid?.(scope);
    const account = selfUid ? { ...slot.account, selfUid } : slot.account;
    slot.forceQr = false;
    const raw = { type: 'start', ...scope, account, credentials, quota: quota.snapshot };
    return { start: ipc.parseSupervisorMessage(raw, scope) };
  }

  #spawn(slot: Slot, start: ipc.SupervisorMessage): void {
    let child: SessionChild;
    try {
      child = this.#d.fork(slot.account);
    } catch {
      return this.#ended(slot, 'restart', 'FORK_FAILED', null, false);
    }
    const run = Object.assign(new Run(), { child, gen: ++slot.gen, startedAt: this.#now() });
    slot.run = run;
    slot.state = 'running';
    this.#invalidate(slot);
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
    // Generation-bound; the current child's messages count even after its exit (until the next).
    if (run.gen !== slot.gen) {
      return slot.log.warn(GATEWAY_LOG.ipcRejected, { code: 'IPC_STALE_CHILD' });
    }
    let m: ipc.ChildMessage;
    try {
      m = ipc.parseChildMessage(raw, slot.scope, this.#wall());
    } catch (err) {
      const code = err instanceof ipc.IpcError ? err.code : 'IPC_INVALID';
      slot.log.warn(GATEWAY_LOG.ipcRejected, { code });
      if (code === 'IPC_SCOPE_MISMATCH') void this.#stopChild(slot, run, 'blocked');
      return;
    }
    if (m.type === 'quota_request') return this.#queue(slot, () => this.#reserve(slot, run, m));
    if (m.type === 'credentials') {
      if (this.#identityChanged(slot, m.selfUid)) this.#invalidate(slot);
      return this.#queue(
        slot,
        async () => {
          if (run.verdict === 'account_mismatch') return; // refuse every later save from this login
          try {
            await this.#d.credentials.save(slot.account, m.credentials, {
              selfUid: m.selfUid,
              displayName: m.displayName,
            });
            slot.log.info(GATEWAY_LOG.credentialsSaved);
            if (!(await this.#post(run, { type: 'credentials_saved', ...slot.scope })))
              this.#signal(run, 'SIGTERM');
          } catch (err) {
            if (
              !(err instanceof DbCredentialError || err instanceof CredentialStoreError) ||
              (err.code !== 'CREDENTIALS_ACCOUNT_MISMATCH' &&
                err.code !== 'CREDENTIALS_ACCOUNT_IN_USE')
            )
              throw err;
            this.#raise(slot, run, 'account_mismatch'); // memory only: TerminalReason excludes it
            slot.log.warn(GATEWAY_LOG.credentialsRejected, {
              code:
                err.code === 'CREDENTIALS_ACCOUNT_IN_USE' ? 'ACCOUNT_IN_USE' : 'ACCOUNT_MISMATCH',
            });
            const refused = {
              type: 'credentials_refused',
              ...slot.scope,
              reason: 'account_mismatch',
            } as const;
            if (!(await this.#post(run, refused))) this.#signal(run, 'SIGTERM');
            run.timer ??= this.#scheduler.setTimeout(
              () => this.#signal(run, 'SIGKILL'),
              STOP_KILL_MS,
            );
          }
        },
        GATEWAY_LOG.credentialsRejected,
      );
    }
    const gone = run.finished || run.code !== undefined; // exited: its QR/status are stale
    if (m.type === 'qr' && !gone && !slot.draining && !this.#stopping) {
      const qr = { image: m.image, expiresAt: m.expiresAt };
      slot.qr = qr;
      this.#qrWrite(slot, () => this.#d.qr!.put(slot.scope, qr));
    }
    if (m.type === 'qr') return;
    if (m.type === 'qr_cleared') return this.#clearQr(slot);
    if (m.type === 'sync_progress') return this.#syncProgress.get(m.requestId)?.(m);
    if (
      m.type === 'send_result' ||
      m.type === 'profile_result' ||
      m.type === 'lookup_result' ||
      m.type === 'contacts_result' ||
      m.type === 'group_history_result' ||
      m.type === 'sync_messages_result'
    ) {
      try {
        if (slot.pending.settle(m) === 'late' && m.type === 'send_result')
          this.#late(slot, m.requestId, m.result);
      } catch {
        slot.log.warn(GATEWAY_LOG.ipcRejected, { code: 'IPC_UNCORRELATED' });
      }
      return;
    }
    const { state, closeCode, reason } = m.status;
    slot.log.info(GATEWAY_LOG.sessionState, { state, closeCode: closeCode ?? undefined });
    slot.lastAt = Math.max(slot.lastAt, Date.parse(m.status.at));
    // Unknown unless this one was streamed: a status taken later (backpressure) may already have
    // replaced what the stream showed, so the next end is written again (the core dedups it).
    slot.streamed = m.streamed ? state : null;
    const was = slot.session?.state;
    if (!gone) {
      slot.session = { state, reason }; // a gone child's status: its verdict only
      const changed = this.#identityChanged(slot, m.status.selfUid);
      if (changed || (state === 'connected') !== (was === 'connected')) this.#invalidate(slot);
    }
    if (state === 'connected') this.#clearQr(slot);
    // Probe heartbeats repeat `connected`: only a transition to it is a (re)connection.
    if (state === 'connected' && was !== 'connected' && !gone && !slot.draining && !this.#stopping)
      this.#hook(slot, 'onConnected');
    if (reason) run.reasons.add(reason);
    if (reason === 'account_mismatch') this.#raise(slot, run, 'account_mismatch');
    if (state === 'taken_over') this.#raise(slot, run, 'taken_over');
  }

  /** Records the login identity; true when it replaced a different one. */
  #identityChanged(slot: Slot, selfUid: string | null | undefined): boolean {
    if (!selfUid) return false;
    const changed = slot.selfUid !== null && slot.selfUid !== selfUid;
    slot.selfUid = selfUid;
    return changed;
  }

  /** Retires the authenticated session: its pending lookups fail and its cached ones are dropped. */
  #invalidate(slot: Slot): void {
    slot.auth = ++this.#generation;
    for (const id of slot.run?.lookups ?? []) slot.pending.drop(id);
    try {
      this.#d.onInvalidated?.({ ...slot.scope });
    } catch {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'LOOKUP_HOOK_FAILED' });
    }
  }

  #hook(slot: Slot, name: 'onConnected' | 'onStopped'): void {
    const scope = { ...slot.scope };
    void Promise.try(() => this.#d[name]?.(scope)).catch(() =>
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'CONTACT_HOOK_FAILED' }),
    );
  }

  /** A late result (its caller got `unknown`) goes to the hook; logged by code only. */
  #late(slot: Slot, requestId: string, result: SendResult): void {
    const sdkCode = result.status === 'failed' ? result.sdkCode : undefined;
    slot.log.info(GATEWAY_LOG.sessionError, {
      code: 'LATE_SEND_RESULT',
      ...(sdkCode === undefined ? {} : { sdkCode }),
    });
    try {
      this.#d.onLateResult?.(slot.account, requestId, result);
    } catch {
      slot.log.warn(GATEWAY_LOG.sessionError, { code: 'LATE_RESULT_HOOK_FAILED' });
    }
  }

  /** In order after the account's earlier writes; a failure is logged and never blocks the rest. */
  #queue(
    slot: Slot,
    write: () => Promise<void>,
    msg: GatewayLogMessage = GATEWAY_LOG.sessionError,
  ) {
    const failed = (err: unknown) => slot.log.warn(msg, { err }); // its type and code only
    slot.writes = slot.writes.then(write).then(() => undefined, failed);
  }

  /** Stores the call at max(at, now) past the skew check (#118), then answers (none: over-count). */
  async #reserve(slot: Slot, run: Run, m: ipc.QuotaRequest): Promise<void> {
    if (run.code !== undefined) return; // exited: nothing to answer, nothing reserved
    const at = ipc.reservationTime(m, this.#wall()); // max(at, now), null when skewed
    const result =
      at === null
        ? ({ outcome: 'unavailable', code: 'QUOTA_CLOCK_SKEW' } as const)
        : await this.#d.quota.reserve(slot.account, m.kind, at); // never rejects
    const warn = (code: string) => slot.log.warn(GATEWAY_LOG.sessionError, { code });
    if (result.outcome === 'unavailable') warn(result.code);
    else if (result.overCeiling) warn('QUOTA_OVER_CEILING'); // recorded all the same (h1)
    const ack = { type: 'quota_ack', ...slot.scope, requestId: m.requestId, kind: m.kind } as const;
    void this.#post(run, { ...ack, outcome: result.outcome });
  }

  /** Usually right before a normal `exit`: no warning; SIGKILL only if no exit ever follows. */
  #onDisconnect(slot: Slot, run: Run): void {
    run.ipcClosed = true;
    if (slot.run === run) this.#invalidate(slot);
    for (const id of run.profiles) slot.pending.drop(id);
    if (run.code !== undefined) return this.#finish(slot, run);
    run.timer ??= this.#scheduler.setTimeout(() => this.#signal(run, 'SIGKILL'), STOP_KILL_MS);
  }

  #onExit(slot: Slot, run: Run, code: number | null): void {
    if (run.code !== undefined) return;
    run.code = code;
    if (slot.run === run) this.#invalidate(slot);
    for (const id of run.profiles) slot.pending.drop(id);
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
    run.finished = true;
    this.#clearQr(slot);
    slot.session = null;
    this.#hook(slot, 'onStopped');
    for (const id of run.sends) slot.pending.drop(id); // its waiters resolve `unknown`
    const seen = (...reasons: string[]) => reasons.some((r) => run.reasons.has(r));
    // Exit 64 and 78 by the reason the child reported; without one, never a QR or scope fault.
    const qr = seen('qr_declined', 'qr_expired');
    if (run.code === CHILD_EXIT.terminal) raise(run, qr ? 'qr_declined' : 'unknown_terminal');
    const scope = seen('scope_mismatch', 'ipc_scope_mismatch');
    if (run.code === CHILD_EXIT.blocked) raise(run, scope ? 'blocked' : 'config');
    if (this.#stopping) raise(run, 'stopped');
    if (this.#now() - run.startedAt >= HEALTHY_RUN_MS) slot.step = 0;
    const v = run.verdict; // none: 1, a crash, a signal, an exit 0 nobody asked for
    const code = `EXIT_${(v ?? 'restart').toUpperCase()}`;
    slot.log.warn(GATEWAY_LOG.childExited, { code });
    this.#ended(slot, v ? kindOf(v) : 'restart', code, v && markOf(v), true, v ?? 'child_exited');
    run.done.resolve(); // after the marker write is queued: stop() awaits it
  }

  /** Raises `run`'s verdict; raised after its end, it still applies (restart cancelled, persisted). */
  #raise(slot: Slot, run: Run, v: Verdict): void {
    if (!raise(run, v)) return;
    if (slot.run === run) this.#invalidate(slot); // before the child is retired
    if (!run.finished) return;
    this.#scheduler.clearTimeout(slot.timer); // a pending restart is cancelled
    slot.timer = null;
    this.#ended(slot, kindOf(v), `LATE_${v.toUpperCase()}`, markOf(v), true, v);
  }

  /**
   * What follows an end: a backoff restart (`crash`: counted in the budget), or the account rests.
   * `reason`: the status reason the stream gets if it does not show this end yet (#endStatus).
   */
  #ended(
    slot: Slot,
    kind: ExitKind,
    code: string,
    mark: TerminalReason | null,
    crash = true,
    reason = code.toLowerCase(),
  ) {
    if (kind === 'restart' && !this.#stopping) {
      const now = this.#now();
      slot.restarts = slot.restarts.filter((t) => now - t < 60 * 60_000);
      if (slot.restarts.length < MAX_RESTARTS_PER_HOUR || !crash) {
        if (crash) slot.restarts.push(now);
        this.#endStatus(slot, 'disconnected', reason);
        return this.#restartLater(slot, code, slot.restarts.length);
      }
      slot.log.error(GATEWAY_LOG.childExited, { code: 'RESTART_BUDGET_EXHAUSTED' });
      [kind, mark, reason] = ['blocked', 'blocked', 'restart_budget_exhausted'];
    }
    slot.state = kind === 'restart' ? 'stopped' : kind;
    if (mark !== null) this.#queue(slot, () => this.#mark(slot, mark));
    const state: SessionState =
      kind === 'blocked'
        ? 'blocked'
        : reason === 'taken_over'
          ? 'taken_over'
          : reason === 'account_mismatch'
            ? 'qr_required' // as the child reports it: the owner scans with the right account
            : 'disconnected';
    this.#endStatus(slot, state, reason);
  }

  /** Writes `state` to the account stream unless it already shows it; in order with the writes. */
  #endStatus(slot: Slot, state: SessionState, reason: string): void {
    const write = this.#d.status;
    if (!write || slot.streamed === state) return;
    slot.streamed = state;
    slot.lastAt = Math.max(this.#wall(), slot.lastAt + 1);
    const status = sessionStatusSchema.parse({
      ...slot.scope,
      state,
      reason,
      closeCode: null,
      lastProbeAt: null,
      at: new Date(slot.lastAt).toISOString(),
    });
    this.#queue(slot, () =>
      Promise.try(() => write(slot.account, status)).catch(() => {
        if (slot.streamed === state) slot.streamed = null; // a later end tries again
        slot.log.warn(GATEWAY_LOG.sessionError, { code: 'STATUS_STREAM_FAILED' });
      }),
    );
  }

  /** Persists the end; retries a retryable failure (unref'd backoff, one last try on stop()). */
  async #mark(slot: Slot, reason: TerminalReason): Promise<void> {
    for (let delay = RESTART_BASE_MS; ; delay = Math.min(delay * 2, RESTART_MAX_MS)) {
      try {
        return await this.#d.quota.markTerminal(slot.account, reason);
      } catch (err) {
        slot.log.error(GATEWAY_LOG.sessionError, { err }); // its type and code only
        if (!isRetryable(err) || this.#stopping || slot.draining) return;
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      const timer = this.#scheduler.setTimeout(() => resolve(), delay);
      (timer as { unref?: () => void } | null)?.unref?.();
      slot.wake = () => resolve();
      await promise;
      this.#scheduler.clearTimeout(timer);
      slot.wake = null;
    }
  }

  #restartLater(slot: Slot, code: string, attempt: number): void {
    const delay = Math.min(RESTART_BASE_MS * 2 ** slot.step++, RESTART_MAX_MS);
    slot.state = 'waiting';
    slot.log.info(GATEWAY_LOG.childRestartScheduled, { code, attempt, durationMs: delay });
    slot.timer = this.#scheduler.setTimeout(() => {
      slot.timer = null;
      void this.#launch(slot);
    }, delay);
  }

  /** Raises `run`'s verdict first (it still applies after the end), then stops a live child. */
  #stopChild(slot: Slot, run: Run, verdict: 'stopped' | 'blocked'): Promise<void> {
    this.#raise(slot, run, verdict);
    if (run.code !== undefined) return run.done.promise;
    const stop = { type: 'stop', ...slot.scope } as const;
    void this.#post(run, stop).then((ok) => ok || this.#signal(run, 'SIGTERM'));
    run.timer ??= this.#scheduler.setTimeout(() => this.#signal(run, 'SIGKILL'), STOP_KILL_MS);
    return run.done.promise;
  }

  #signal(run: Run, signal: NodeJS.Signals): void {
    if (run.code === undefined) run.child.kill(signal);
  }

  #post(run: Run, message: ipc.SupervisorMessage): Promise<boolean> {
    if (run.code !== undefined || !run.child.connected) return Promise.resolve(false);
    return new Promise((resolve) => void run.child.send(message, (error) => resolve(!error)));
  }

  async #within(work: Promise<unknown>, ms: number): Promise<boolean> {
    const { promise: late, resolve } = Promise.withResolvers<false>();
    const timer = this.#scheduler.setTimeout(() => resolve(false), ms);
    const settled = await Promise.race([work.then(() => true), late]);
    this.#scheduler.clearTimeout(timer);
    return settled;
  }
}

/** Raises `run`'s verdict to `verdict` unless a higher one is already there; true if raised. */
function raise(run: Run, verdict: Verdict): boolean {
  if (run.verdict !== null && ORDER.indexOf(verdict) <= ORDER.indexOf(run.verdict)) return false;
  run.verdict = verdict;
  return true;
}
