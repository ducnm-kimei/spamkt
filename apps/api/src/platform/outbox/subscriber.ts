// Subscriber of outbox events published on Redis pub/sub (S1-16m; tenant-data skill: every channel
// carries the tenant id). The relay (relay.ts) publishes `{eventId, tenantId, type, version, data}`
// on `t:<tenantId>:<type>`; a subscription listens on the pattern `t:*:<type>`, refuses anything
// whose channel, tenant, type or version disagrees with the message or whose data fails the zod
// schema of its (type, version), and hands the rest to its handler with the tenant taken from the
// channel. Pub/sub has no offline delivery and the relay delivers at least once, so every handler is
// idempotent and nothing it does is the only defence (the session cutoff, the 5-minute host cache
// TTL). A handler failure is reported and never stops the others.
import type { Redis } from 'ioredis';
import type { z } from 'zod';

export interface EventSubscription<T = unknown> {
  readonly type: string;
  readonly version: number;
  readonly schema: z.ZodType<T>;
  /** Runs once per delivered, validated event; must be idempotent. */
  readonly handle: (event: { eventId: string; tenantId: string; data: T }) => Promise<void>;
}

export type SubscriberReport = (code: 'EVENT_INVALID' | 'HANDLER_FAILED', error?: unknown) => void;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The subscriber connection: it owns `connection` (pass a dedicated one) and closes it. */
export class EventSubscriber {
  readonly #byType = new Map<string, EventSubscription>();

  constructor(
    private readonly connection: Redis,
    subscriptions: readonly EventSubscription[],
    private readonly report: SubscriberReport,
  ) {
    for (const s of subscriptions) this.#byType.set(s.type, s);
  }

  async start(): Promise<void> {
    this.connection.on('pmessage', (_pattern: string, channel: string, message: string) => {
      void this.#deliver(channel, message);
    });
    await this.connection.psubscribe(...[...this.#byType.keys()].map((t) => `t:*:${t}`));
  }

  async close(): Promise<void> {
    this.connection.disconnect();
  }

  async #deliver(channel: string, message: string): Promise<void> {
    const [prefix, tenantId, type, ...rest] = channel.split(':');
    const subscription = type === undefined ? undefined : this.#byType.get(type);
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return this.report('EVENT_INVALID');
    }
    const m = parsed as Record<string, unknown> | null;
    if (
      prefix !== 't' ||
      rest.length > 0 ||
      subscription === undefined ||
      tenantId === undefined ||
      !UUID.test(tenantId) ||
      m === null ||
      typeof m !== 'object' ||
      m.tenantId !== tenantId ||
      m.type !== type ||
      m.version !== subscription.version ||
      typeof m.eventId !== 'string' ||
      !UUID.test(m.eventId)
    ) {
      return this.report('EVENT_INVALID');
    }
    const data = subscription.schema.safeParse(m.data);
    if (!data.success) return this.report('EVENT_INVALID');
    try {
      await subscription.handle({ eventId: m.eventId, tenantId, data: data.data });
    } catch (error) {
      this.report('HANDLER_FAILED', error);
    }
  }
}
