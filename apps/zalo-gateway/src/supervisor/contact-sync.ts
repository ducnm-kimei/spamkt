import { MAX_TIMER_MS } from '../channel/send-limits.js';
import { MAX_CONTACT_UPSERT, MAX_GROUPS_TO_PULL, type TenantQueries } from '../db/gateway-db.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { ContactsResult, GroupHistoryResult, IpcScope } from '../session/ipc.js';
import { systemScheduler, type Scheduler } from '../session/lifecycle.js';

export const CONTACT_SYNC_MIN_INTERVAL_MS = 3_600_000; // 1 h
export const CONTACT_SYNC_PERIOD_MS = 86_400_000; // 24 h
export const GROUP_HISTORY_PER_RUN = 10; // S15-15d: groups whose history one successful sync pulls
export const GROUP_HISTORY_GAP_MS = 2_000;
const MAX_RETRY_BYPASSES = 3;

export type ContactQueries = Pick<
  TenantQueries,
  'lastContactSync' | 'upsertContacts' | 'markContactsGone' | 'groupsToPull' | 'markHistoryPulled'
>;
export interface ContactSyncDeps {
  db: { withTenant<T>(tenantId: string, fn: (q: ContactQueries) => Promise<T>): Promise<T> };
  request: (scope: IpcScope) => Promise<ContactsResult>;
  /** S15-15d: one group's history through the child's durable ingress. */
  groupHistory: (scope: IpcScope, groupId: string) => Promise<GroupHistoryResult>;
  log: Pick<GatewayLogger, 'info' | 'warn'>;
  now?: () => number;
  timers?: Scheduler;
  minIntervalMs?: number;
  periodMs?: number;
}

export class ContactSync {
  readonly #d: ContactSyncDeps;
  readonly #now: () => number;
  readonly #timers: Scheduler;
  readonly #minIntervalMs: number;
  readonly #periodMs: number;
  readonly #inflight = new Map<string, Promise<void>>(); // by account id
  readonly #periodic = new Map<string, unknown>(); // by account id: the 24 h timer
  readonly #lastRun = new Map<string, number>(); // by account id: syncAt of the last full write
  readonly #retry = new Map<string, { bypasses: number; lastAttemptAt: number }>();
  /** By account id: row ids of groups whose pull failed, longest-failed first (S15-15d). */
  readonly #historyFailed = new Map<string, Set<string>>();
  #closed = false;

  constructor(deps: ContactSyncDeps) {
    const min = deps.minIntervalMs ?? CONTACT_SYNC_MIN_INTERVAL_MS;
    const period = deps.periodMs ?? CONTACT_SYNC_PERIOD_MS;
    if (!(Number.isSafeInteger(min) && min >= CONTACT_SYNC_MIN_INTERVAL_MS))
      throw new RangeError('minIntervalMs may only tighten the contact sync');
    if (!(Number.isSafeInteger(period) && period >= CONTACT_SYNC_PERIOD_MS))
      throw new RangeError('periodMs may only tighten the contact sync');
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
    this.#timers = deps.timers ?? systemScheduler;
    this.#minIntervalMs = min;
    this.#periodMs = period;
  }

  onConnected(scope: IpcScope): Promise<void> {
    if (this.#closed) return Promise.resolve();
    const key = scope.channelAccountId.toLowerCase();
    if (!this.#periodic.has(key)) this.#arm({ ...scope }, key);
    return this.#trigger(scope, key);
  }

  onStopped(scope: IpcScope): void {
    const key = scope.channelAccountId.toLowerCase();
    this.#timers.clearTimeout(this.#periodic.get(key));
    this.#periodic.delete(key);
    this.#retry.delete(key);
    this.#lastRun.delete(key);
    this.#historyFailed.delete(key);
  }

  async stop(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#periodic.values()) this.#timers.clearTimeout(timer);
    this.#periodic.clear();
    await Promise.allSettled([...this.#inflight.values()]);
  }

  #arm(scope: IpcScope, key: string, remaining = this.#periodMs): void {
    const delay = Math.min(remaining, MAX_TIMER_MS);
    const timer: unknown = this.#timers.setTimeout(() => {
      if (this.#periodic.get(key) !== timer) return; // cleared meanwhile
      this.#periodic.delete(key);
      if (this.#closed) return;
      if (remaining > delay) return this.#arm(scope, key, remaining - delay);
      this.#arm(scope, key);
      void this.#trigger(scope, key);
    }, delay);
    this.#periodic.set(key, timer);
  }

  #trigger(scope: IpcScope, key: string): Promise<void> {
    const running = this.#inflight.get(key);
    if (running) return running;
    const run = this.#run(scope, key)
      .catch(() => undefined)
      .finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, run);
    return run;
  }

  async #run(scope: IpcScope, key: string): Promise<void> {
    let code = 'READ_FAILED';
    try {
      const retry = this.#retry.get(key);
      if (!retry || retry.bypasses >= MAX_RETRY_BYPASSES) {
        const stored = await this.#d.db.withTenant(scope.tenantId, (q) =>
          q.lastContactSync(scope.channelAccountId),
        );
        const last = Math.max(
          stored?.getTime() ?? -Infinity,
          this.#lastRun.get(key) ?? -Infinity,
          retry?.lastAttemptAt ?? -Infinity,
        );
        if (this.#now() - last < this.#minIntervalMs) return;
        if (retry) retry.bypasses = 0;
      } else retry.bypasses++;
      if (this.#closed || !this.#periodic.has(key)) return;
      const syncAt = new Date(this.#now());
      if (retry) retry.lastAttemptAt = syncAt.getTime();
      const id = scope.channelAccountId;
      code = 'REQUEST_FAILED';
      const result = await this.#d.request(scope);
      if (!result.ok) return this.#failed(scope, result.code);
      const { users, groups, usersComplete, groupsComplete, dropped } = result.snapshot;
      const rows = [...users, ...groups];
      let gone = 0;
      code = 'WRITE_FAILED';
      for (let i = 0; i < rows.length; i += MAX_CONTACT_UPSERT) {
        const chunk = rows.slice(i, i + MAX_CONTACT_UPSERT);
        await this.#d.db.withTenant(scope.tenantId, (q) => q.upsertContacts(id, syncAt, chunk));
      }
      if (usersComplete || groupsComplete) {
        gone = await this.#d.db.withTenant(scope.tenantId, async (q) => {
          let marked = 0;
          if (usersComplete) marked += await q.markContactsGone(id, 'user', syncAt);
          if (groupsComplete) marked += await q.markContactsGone(id, 'group', syncAt);
          return marked;
        });
      }
      this.#retry.delete(key);
      if (this.#periodic.has(key)) this.#lastRun.set(key, syncAt.getTime());
      code = 'LOG_FAILED';
      this.#d.log.info(GATEWAY_LOG.contactsSynced, {
        ...scope,
        users: users.length,
        groups: groups.length,
        dropped,
        usersComplete,
        groupsComplete,
        gone,
      });
      code = 'HISTORY_FAILED';
      await this.#pullHistories(scope, key);
    } catch {
      // Retrying partial writes may bypass their stored timestamp, but only three times per window.
      if (code === 'WRITE_FAILED' && this.#periodic.has(key) && !this.#retry.has(key))
        this.#retry.set(key, { bypasses: 0, lastAttemptAt: this.#now() });
      this.#failed(scope, code);
    }
  }

  /**
   * After a written snapshot: up to GROUP_HISTORY_PER_RUN groups never pulled, one at a time with a
   * gap. Only a durable pull (`ok`) marks the group; a failure stays for the next run, and
   * `not_connected` (or a stop) ends the loop. Logs counts only.
   *
   * Every resync rewrites `updated_at` of all groups, so the DB order (by id) cannot remember a
   * failure: groups that failed here (other than `not_connected`) are listed behind the others on
   * later runs, longest-failed first, so permanently failing groups never starve the rest.
   */
  async #pullHistories(scope: IpcScope, key: string): Promise<void> {
    const id = scope.channelAccountId;
    const failedBefore = this.#historyFailed.get(key) ?? new Set<string>();
    const limit = Math.min(MAX_GROUPS_TO_PULL, GROUP_HISTORY_PER_RUN + failedBefore.size);
    const listed = await this.#d.db.withTenant(scope.tenantId, (q) => q.groupsToPull(id, limit));
    if (listed.length < limit) {
      // The whole backlog was listed: forget failures of groups since pulled, excluded or gone.
      const present = new Set(listed.map((g) => g.id));
      for (const rowId of failedBefore) if (!present.has(rowId)) failedBefore.delete(rowId);
    }
    const rank = [...failedBefore];
    const groups = [
      ...listed.filter((g) => !failedBefore.has(g.id)),
      ...listed
        .filter((g) => failedBefore.has(g.id))
        .sort((a, b) => rank.indexOf(a.id) - rank.indexOf(b.id)),
    ];
    let pulled = 0;
    let messages = 0;
    let failed = 0;
    for (const [i, group] of groups.slice(0, GROUP_HISTORY_PER_RUN).entries()) {
      if (i > 0) await this.#sleep(GROUP_HISTORY_GAP_MS);
      if (this.#closed || !this.#periodic.has(key)) break;
      const result = await this.#d.groupHistory(scope, group.externalId);
      if (!result.ok) {
        failed++;
        if (result.code === 'not_connected') break; // not the group's fault: keep its place
        this.#markHistoryFailed(key, group.id);
        continue;
      }
      try {
        await this.#d.db.withTenant(scope.tenantId, (q) =>
          q.markHistoryPulled(group.id, new Date(this.#now())),
        );
        this.#historyFailed.get(key)?.delete(group.id);
        pulled++;
        messages += result.count;
      } catch {
        failed++; // durable but unmarked: the next run pulls it again (idempotent by msgId)
      }
    }
    if (groups.length === 0) return;
    this.#d.log.info(GATEWAY_LOG.contactsHistoryPulled, {
      ...scope,
      groups: pulled,
      messages,
      failed,
    });
  }

  /** Moves the group to the back of the failed list; bounded by what one listing can return. */
  #markHistoryFailed(key: string, rowId: string): void {
    if (!this.#periodic.has(key)) return; // stopped meanwhile: onStopped already forgot the account
    const failed = this.#historyFailed.get(key) ?? new Set<string>();
    this.#historyFailed.set(key, failed);
    failed.delete(rowId);
    failed.add(rowId);
    for (const oldest of failed) {
      if (failed.size <= MAX_GROUPS_TO_PULL - GROUP_HISTORY_PER_RUN) break;
      failed.delete(oldest);
    }
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => void this.#timers.setTimeout(resolve, ms));
  }

  #failed(scope: IpcScope, code: string): void {
    this.#d.log.warn(GATEWAY_LOG.contactsSyncFailed, { ...scope, code });
  }
}
