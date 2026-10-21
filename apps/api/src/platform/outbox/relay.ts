// The outbox relay loop and its publisher (S0-08c1; CLAUDE.md invariants 1, 4, 7 and 8), run by the
// worker role (S0-08c2). The loop polls relayBatch() (spa_relay, platform/db) and hands each claimed batch to OutboxPublisher, which
// routes every committed event:
//   `queue.job`  -> the BullMQ queue of its catalogue type (queueOfJob: a shared queue by kind, or
//                   send-<channel_account_id>), jobId `<tenantId>_<eventId>` (deterministic, no ':').
//   anything else (AuditWriter's `audit.<action>` included) -> Redis pub/sub channel
//                   t:<tenantId>:<eventType>, message {eventId, tenantId, type, version, data}.
// The tenant always comes from the outbox row (tenant_id), never the payload: a payload naming
// another tenant is refused. A refused event (unsupported version, malformed envelope, tenant
// mismatch, bad type) is not marked and stays pending (a later build may accept it; quarantine is
// a follow-up). A Redis failure stops the batch: the events delivered before it are marked, the rest
// stay pending and the loop backs off. The relay never writes audit_logs (AuditWriter did, in the
// business transaction) and never logs payloads or Redis error text: ids, codes and counts only.
//
// Delivery is at least once. A crash after Redis accepted an event but before the batch committed
// publishes it again: pub/sub consumers deduplicate on eventId; BullMQ finds the retained job with the
// same jobId and does not add a second one. Pub/sub has no offline delivery: zero subscribers is a
// successful publish, and realtime clients resynchronize from durable storage.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  jobEnvelopeSchema,
  QUEUE_PREFIX,
  type QueueName,
  queueOfJob,
} from '@spamkt/shared';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { type JobsOptions, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import {
  type OutboxEvent,
  OutboxRelayError,
  relayBatch,
  type RelayPublishResult,
} from '../db/index.js';

/** Events claimed per batch (row locks are held while they are published). */
export const RELAY_BATCH_SIZE = 50;
/** Pause after a batch that was not full: the polling interval when the outbox is idle. */
export const RELAY_IDLE_MS = 500;
/** Backoff after a failed batch: doubles from the first value up to the second. */
export const RELAY_BACKOFF_MS = [1_000, 30_000] as const;

/** Options of every relayed job. Completed and failed jobs are retained (never removed), so a
 * replayed event finds its jobId and adds nothing; retention limits are a follow-up. */
export const RELAYED_JOB_OPTIONS = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: false,
  removeOnFail: false,
} as const satisfies JobsOptions;

/** BullMQ job id of a relayed job: tenant and outbox event id, no ':' (BullMQ forbids it). */
export const relayJobId = (event: Pick<OutboxEvent, 'tenantId' | 'id'>) =>
  `${event.tenantId}_${event.id}`;
/** Pub/sub channel of a tenant's event type (tenant-data skill: every channel carries tenant_id). */
export const eventChannel = (tenantId: string, eventType: string) => `t:${tenantId}:${eventType}`;
/** Dotted lowercase codes (`audit.role.updated`), as outbox_events_event_type_format (0003) requires:
 * rechecked, so no ':', '*' or space from a row can reshape the channel. */
const EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

const RELAY_LOG_SPEC = {
  service: 'worker',
  messages: [
    'worker.started',
    'worker.stopped',
    'relay.event_refused',
    'relay.event_failed',
    'relay.batch_failed',
    'redis.error',
  ] as const,
  fields: { eventId: 'uuid', tenantId: 'tenantId', code: 'code', count: 'count', err: 'err' },
} as const;
type RelayLogFields = { [K in keyof typeof RELAY_LOG_SPEC.fields]?: unknown };
type RelayMessage = (typeof RELAY_LOG_SPEC.messages)[number];
export type RelayLogger = ReturnType<typeof createRelayLogger>;
export const createRelayLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<RelayMessage, RelayLogFields>(level, destination, RELAY_LOG_SPEC);

type Refusal =
  | 'RELAY_VERSION_UNSUPPORTED'
  | 'RELAY_JOB_INVALID'
  | 'RELAY_TYPE_INVALID'
  | 'RELAY_TENANT_MISMATCH';
type Delivery = () => Promise<unknown>;

/** Routes claimed events to BullMQ or pub/sub over one Redis connection (owned by the caller). */
export class OutboxPublisher {
  private readonly queues = new Map<QueueName, Queue>();

  constructor(
    private readonly redis: Redis,
    private readonly logger: RelayLogger,
  ) {}

  /** A RelayPublisher: the delivered ids, and whether Redis failed (the loop then backs off). */
  readonly publish = async (
    events: readonly OutboxEvent[],
  ): Promise<RelayPublishResult & { failed: boolean }> => {
    const published: string[] = [];
    for (const event of events) {
      const ids = { eventId: event.id, tenantId: event.tenantId };
      const route = this.route(event);
      if (typeof route === 'string') {
        this.logger.warn('relay.event_refused', { ...ids, code: route });
        continue;
      }
      try {
        await route();
        published.push(event.id);
      } catch (error) {
        this.logger.error('relay.event_failed', { ...ids, code: 'RELAY_REDIS_FAILED', err: error });
        return { published, failed: true };
      }
    }
    return { published, failed: false };
  };

  /** Closes the queues it opened (their shared connection stays the caller's). */
  async close(): Promise<void> {
    const queues = [...this.queues.values()];
    this.queues.clear();
    await Promise.allSettled(queues.map((queue) => queue.close()));
  }

  private route(event: OutboxEvent): Delivery | Refusal {
    const payload = event.payload;
    if (event.eventType === JOB_EVENT_TYPE) {
      if (event.payloadVersion !== JOB_ENVELOPE_VERSION) return 'RELAY_VERSION_UNSUPPORTED';
      const envelope = jobEnvelopeSchema.safeParse(payload).data;
      if (!envelope) return 'RELAY_JOB_INVALID';
      if (envelope.tenantId !== event.tenantId) return 'RELAY_TENANT_MISMATCH';
      if (envelope.jobId !== event.id) return 'RELAY_JOB_INVALID';
      const jobId = relayJobId(event);
      return () =>
        this.queue(queueOfJob(envelope)).add(envelope.type, envelope, {
          ...RELAYED_JOB_OPTIONS,
          jobId,
        });
    }
    if (!EVENT_TYPE.test(event.eventType) || event.eventType.length > 100) {
      return 'RELAY_TYPE_INVALID';
    }
    if (Object.hasOwn(payload, 'tenantId') && payload.tenantId !== event.tenantId) {
      return 'RELAY_TENANT_MISMATCH';
    }
    const message = JSON.stringify({
      eventId: event.id,
      tenantId: event.tenantId,
      type: event.eventType,
      version: event.payloadVersion,
      data: payload,
    });
    return () => this.redis.publish(eventChannel(event.tenantId, event.eventType), message);
  }

  private queue(name: QueueName): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.redis, prefix: QUEUE_PREFIX });
      queue.on('error', () => undefined); // the connection's own listener logs Redis errors
      this.queues.set(name, queue);
    }
    return queue;
  }
}

export interface RelayLoopOptions {
  readonly batchSize?: number;
  readonly idleMs?: number;
  readonly backoffMs?: readonly [first: number, max: number];
}

/** Polls relayBatch until stop(): no pause after a full batch, RELAY_IDLE_MS otherwise, an
 * exponential backoff after a failure. Requires openOutboxRelay(); stop() awaits the batch in flight. */
export class OutboxRelayLoop {
  private readonly stopping = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    private readonly publisher: OutboxPublisher,
    private readonly logger: RelayLogger,
    private readonly options: RelayLoopOptions = {},
  ) {}

  start(): void {
    this.running ??= this.run();
  }

  /** Stops polling and waits for the batch in flight (bounded by the relay's publish timeout). */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.running;
  }

  private async run(): Promise<void> {
    const size = this.options.batchSize ?? RELAY_BATCH_SIZE;
    const [first, max] = this.options.backoffMs ?? RELAY_BACKOFF_MS;
    let failures = 0;
    while (!this.stopping.signal.aborted) {
      let failed = false;
      let full = false;
      try {
        const result = await relayBatch(size, async (events) => {
          const outcome = await this.publisher.publish(events);
          failed = outcome.failed;
          return outcome;
        });
        full = result.published === size;
      } catch (error) {
        failed = true;
        const code = error instanceof OutboxRelayError ? error.code : undefined;
        this.logger.error('relay.batch_failed', { code, err: error });
      }
      failures = failed ? failures + 1 : 0;
      const wait = failed
        ? Math.min(max, first * 2 ** Math.min(failures - 1, 20))
        : full
          ? 0
          : (this.options.idleMs ?? RELAY_IDLE_MS);
      await sleep(wait, undefined, { signal: this.stopping.signal }).catch(() => undefined);
    }
  }
}
