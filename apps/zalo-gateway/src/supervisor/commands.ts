// Dedicated pub/sub socket; DB listings remain authoritative, including after reconnect.
import {
  CHANNEL_ACCOUNT_COMMAND_EVENT,
  CHANNEL_ACCOUNT_COMMAND_PATTERN,
  channelAccountCommandSchema,
  parseChannelAccountCommandChannel,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { SyncDiag } from '../channel/sync-diag.js';
import type { SyncMessagesResult } from '../session/ipc.js';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Supervisor } from './supervisor.js';
/** How far back a phone sync reaches (zca `syncMessages` default is 14 days; the IPC allows 30). */
const SYNC_DAYS = 30;
/** A sync gives up after this many attempts, or after this many in a row that stored nothing new. */
const MAX_ATTEMPTS = 30;
const MAX_STALLED = 3;
/** Times `resumeDelayMs` to wait for the restarted session before an attempt counts. */
const MAX_RESUME_WAITS = 180; // 15 min: past the longest restart backoff and a contact collection
/**
 * Sync attempts per account and rolling hour that may end in a restarted session. The supervisor
 * blocks an account after MAX_RESTARTS_PER_HOUR (10): the rest stays for ordinary failures.
 */
export const MAX_DROPS_PER_HOUR = 4;
const HOUR_MS = 3_600_000;
/**
 * How long a stopped sync remembers what it stored, so the next request goes on from there. Short:
 * a remembered conversation is not asked again, and may have had messages since.
 */
const RESUME_MEMORY_MS = 2 * HOUR_MS;

/** The session restarts after it: counts against the supervisor's restart budget. */
const dropped = (result: Extract<SyncMessagesResult, { ok: false }>): boolean =>
  result.code === 'sync_messages_failed' ||
  result.code === 'sync_ingest_failed' ||
  result.diag?.cause === 'connection_closed' ||
  result.diag?.cause === 'not_listening';

/** Worth another attempt: the link or the session dropped. Not a refusal by Zalo or the owner. */
const resumable = (result: Extract<SyncMessagesResult, { ok: false }>): boolean => {
  // The child exited mid-sync; or a batch was not stored (what is stored is skipped next time).
  if (result.code === 'sync_messages_failed' || result.code === 'sync_ingest_failed') return true;
  if (result.code !== 'sync_sdk_failed') return false;
  const cause = result.diag?.cause;
  return (
    cause === 'connection_closed' ||
    cause === 'network' ||
    cause === 'not_listening' ||
    cause === 'request_timeout' ||
    cause === 'phone_stalled'
  );
};
const envelope = z.strictObject({
  eventId: z.uuid(),
  tenantId: z.uuid(),
  type: z.literal(CHANNEL_ACCOUNT_COMMAND_EVENT),
  version: z.literal(1),
  data: channelAccountCommandSchema,
});
export class CommandSubscriber {
  readonly client: Redis;
  readonly #seen = new Map<string, number>();
  #tail = Promise.resolve();
  #closed = false;
  #interrupted = false;
  readonly #syncing = new Set<string>();
  readonly #drops = new Map<string, number[]>(); // by account: monotonic times within the hour
  // By account: what an unfinished sync stored. Memory only: a gateway restart forgets it.
  readonly #stored = new Map<string, { since: number; done: Set<string> }>();
  constructor(
    redis: Redis,
    private readonly supervisor: Pick<Supervisor, 'listed' | 'rescan' | 'syncMessages'>,
    private readonly reconcileNow: () => Promise<void>,
    private readonly log: GatewayLogger,
    /** Waits between attempts of a dropped sync (tests pass 0). */
    private readonly resumeDelayMs = 5_000,
  ) {
    this.client = redis.duplicate({ lazyConnect: true });
    this.client.on('error', () => this.#warn('COMMAND_FAILED'));
    for (const event of ['end', 'reconnecting'] as const)
      this.client.on(event, () => {
        this.#interrupted = true;
      });
    this.client.on('ready', () => {
      if (!this.#interrupted || this.#closed) return;
      this.#interrupted = false;
      this.#enqueue(() => this.reconcileNow());
    });
    this.client.on('pmessage', (_pattern, channel, message) => {
      if (!this.#closed) this.#enqueue(() => this.#receive(channel, message));
    });
  }
  async start(): Promise<void> {
    await this.client.connect();
    if (!this.#closed) await this.client.psubscribe(CHANNEL_ACCOUNT_COMMAND_PATTERN);
  }
  #warn(code: string): void {
    this.log.warn(GATEWAY_LOG.reconcile, { code });
  }
  #enqueue(work: () => Promise<void>): void {
    this.#tail = this.#tail.then(work).catch(() => this.#warn('COMMAND_FAILED'));
  }
  async #receive(channel: string, message: string): Promise<void> {
    const tenant = parseChannelAccountCommandChannel(channel);
    let raw: unknown;
    try {
      raw = JSON.parse(message);
    } catch {
      return this.#warn('COMMAND_INVALID');
    }
    const parsed = envelope.safeParse(raw);
    if (!tenant || !parsed.success) return this.#warn('COMMAND_INVALID');
    const e = parsed.data;
    if (e.tenantId.toLowerCase() !== tenant) return this.#warn('COMMAND_FOREIGN');
    const now = Date.now(),
      id = e.eventId.toLowerCase();
    for (const [key, at] of this.#seen) if (now - at >= 600_000) this.#seen.delete(key);
    const seenAt = this.#seen.get(id);
    if (seenAt !== undefined) {
      this.#seen.delete(id);
      this.#seen.set(id, seenAt);
      return this.#warn('COMMAND_DUPLICATE');
    }
    this.#seen.set(id, now);
    if (this.#seen.size > 1000) this.#seen.delete(this.#seen.keys().next().value!);
    await this.reconcileNow();
    const command = e.data.command;
    if ((command !== 'rescan' && command !== 'sync_messages') || this.#closed) return;
    const accountId = e.data.channelAccountId.toLowerCase();
    const listed = this.supervisor.listed(accountId);
    if (listed?.tenantId !== tenant || listed.desiredState !== 'running')
      return this.#warn('COMMAND_FOREIGN');
    if (command === 'sync_messages') {
      // Waits for the phone owner (minutes): never inside the command queue, which also carries start/stop.
      void this.#syncMessages({ tenantId: tenant, channelAccountId: accountId });
      return;
    }
    await this.supervisor.rescan(accountId);
  }
  /**
   * One phone history sync, last 30 days, into the durable ingress. A dropped socket restarts the
   * session; the sync then goes on with the conversations not yet stored. Logs counts only.
   */
  async #syncMessages(scope: { tenantId: string; channelAccountId: string }): Promise<void> {
    if (this.#syncing.has(scope.channelAccountId)) {
      return void this.log.warn(GATEWAY_LOG.messagesSyncFailed, { ...scope, code: 'busy' });
    }
    if (this.#recentDrops(scope.channelAccountId).length >= MAX_DROPS_PER_HOUR) {
      return void this.log.warn(GATEWAY_LOG.messagesSyncFailed, { ...scope, code: 'DROP_BUDGET' });
    }
    this.#syncing.add(scope.channelAccountId);
    const kept = this.#stored.get(scope.channelAccountId);
    const memory =
      kept && performance.now() - kept.since < RESUME_MEMORY_MS
        ? kept
        : { since: performance.now(), done: new Set<string>() };
    this.#stored.set(scope.channelAccountId, memory);
    const { done } = memory;
    let stalled = 0;
    let waits = 0;
    let uncounted = false; // the last failure left the session up, as far as it showed
    try {
      for (let attempt = 1; !this.#closed; attempt++) {
        const before = done.size;
        const result = await this.supervisor.syncMessages(scope, SYNC_DAYS, true, {
          skip: [...done],
          onProgress: (p) => {
            for (const partition of p.partitions) done.add(partition);
            this.log.info(GATEWAY_LOG.messagesSyncProgress, {
              ...scope,
              count: p.done,
              conversations: p.total,
              messages: p.messages,
            });
            for (const [reason, count] of Object.entries(p.skips ?? {}))
              this.log.info(GATEWAY_LOG.messagesSyncProgress, {
                ...scope,
                code: `SYNC_SKIP_${reason}`,
                count,
              });
          },
        });
        if (!result.ok) {
          // Still reconnecting (or the contact sync of the new session runs): wait, not an attempt.
          const waiting = result.code === 'not_connected' || result.code === 'busy';
          if (attempt > 1 && waiting && ++waits <= MAX_RESUME_WAITS) {
            // A silently dead socket: the failure said a timeout, the probe then restarted it.
            if (uncounted && result.code === 'not_connected') {
              this.#recentDrops(scope.channelAccountId).push(performance.now());
              uncounted = false;
            }
            attempt--;
            await this.#pause(this.resumeDelayMs);
            continue;
          }
          this.#logDiag(scope, result.diag);
          this.log.warn(GATEWAY_LOG.messagesSyncFailed, {
            ...scope,
            code: result.code,
            ...(result.sdkCode === undefined ? {} : { sdkCode: result.sdkCode }),
          });
          stalled = done.size > before ? 0 : stalled + 1;
          const drops = this.#recentDrops(scope.channelAccountId);
          if (dropped(result)) drops.push(performance.now());
          uncounted = !dropped(result);
          if (drops.length >= MAX_DROPS_PER_HOUR) {
            return void this.log.warn(GATEWAY_LOG.messagesSyncFailed, {
              ...scope,
              code: 'DROP_BUDGET',
              count: done.size,
            });
          }
          if (!resumable(result) || stalled >= MAX_STALLED || attempt >= MAX_ATTEMPTS) return;
          waits = 0;
          this.log.info(GATEWAY_LOG.messagesSyncResumed, {
            ...scope,
            attempt: attempt + 1,
            count: done.size,
          });
          await this.#pause(this.resumeDelayMs);
          continue;
        }
        this.#stored.delete(scope.channelAccountId); // complete: the next request starts over
        this.#logDiag(scope, result.diag);
        this.log.info(GATEWAY_LOG.messagesSynced, {
          ...scope,
          conversations: result.conversations,
          messages: result.messages,
          ingested: result.ingested,
          skipped: result.skipped,
          errors: result.errors,
        });
        // msgType histogram, one line per type (the sync protocol's numeric codes, no content).
        for (const [type, count] of Object.entries(result.types))
          this.log.info(GATEWAY_LOG.messagesSynced, { ...scope, code: `SYNC_TYPE_${type}`, count });
        return;
      }
    } catch {
      this.log.warn(GATEWAY_LOG.messagesSyncFailed, { ...scope, code: 'sync_messages_failed' });
    } finally {
      this.#syncing.delete(scope.channelAccountId);
    }
  }
  #recentDrops(account: string): number[] {
    const since = performance.now() - HOUR_MS;
    const drops = (this.#drops.get(account) ?? []).filter((t) => t > since);
    this.#drops.set(account, drops);
    return drops;
  }
  #pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  #logDiag(scope: object, diag: SyncDiag | undefined): void {
    if (!diag) return;
    const { stage, cause, batches, socketError, closeReason, ...counts } = diag;
    const code = socketError ?? closeReason; // 1006 has no reason, only the socket error
    this.log.info(GATEWAY_LOG.messagesSyncDiag, {
      ...scope,
      ...counts,
      stage,
      cause,
      count: batches,
      ...(code === undefined ? {} : { code }),
    });
  }
  async close(): Promise<void> {
    this.#closed = true;
    try {
      if (this.client.status === 'ready')
        await this.client
          .punsubscribe(CHANNEL_ACCOUNT_COMMAND_PATTERN)
          .catch(() => this.#warn('COMMAND_FAILED'));
      await this.#tail;
      if (this.client.status === 'ready')
        await this.client.quit().catch(() => this.#warn('COMMAND_FAILED'));
    } finally {
      this.client.disconnect();
    }
  }
}
