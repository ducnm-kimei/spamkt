// Dedicated pub/sub socket; DB listings remain authoritative, including after reconnect.
import {
  CHANNEL_ACCOUNT_COMMAND_EVENT,
  CHANNEL_ACCOUNT_COMMAND_PATTERN,
  channelAccountCommandSchema,
  parseChannelAccountCommandChannel,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import type { Supervisor } from './supervisor.js';
/** How far back a phone sync reaches (zca `syncMessages` default is 14 days). */
const SYNC_DAYS = 14;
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
  constructor(
    redis: Redis,
    private readonly supervisor: Pick<Supervisor, 'listed' | 'rescan' | 'syncMessages'>,
    private readonly reconcileNow: () => Promise<void>,
    private readonly log: GatewayLogger,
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
  /** One phone history sync, last 14 days, into the durable ingress. Logs counts only. */
  async #syncMessages(scope: { tenantId: string; channelAccountId: string }): Promise<void> {
    try {
      const result = await this.supervisor.syncMessages(scope, SYNC_DAYS, true);
      if (!result.ok)
        return void this.log.warn(GATEWAY_LOG.messagesSyncFailed, {
          ...scope,
          code: result.code,
          ...(result.sdkCode === undefined ? {} : { sdkCode: result.sdkCode }),
        });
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
    } catch {
      this.log.warn(GATEWAY_LOG.messagesSyncFailed, { ...scope, code: 'sync_messages_failed' });
    }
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
