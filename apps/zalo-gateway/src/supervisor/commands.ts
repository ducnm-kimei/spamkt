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
    private readonly supervisor: Pick<Supervisor, 'listed' | 'rescan'>,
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
    if (e.data.command !== 'rescan' || this.#closed) return;
    const accountId = e.data.channelAccountId.toLowerCase();
    const listed = this.supervisor.listed(accountId);
    if (listed?.tenantId !== tenant || listed.desiredState !== 'running')
      return this.#warn('COMMAND_FOREIGN');
    await this.supervisor.rescan(accountId);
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
