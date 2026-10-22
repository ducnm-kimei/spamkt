// The outbox relay loop and its publisher (S0-08c1; CLAUDE.md invariants 1, 4, 6, 7 and 8), run by the
// worker role (S0-08c2). The loop polls relayBatch() (spa_relay, platform/db) and hands each claimed batch to OutboxPublisher, which
// routes every committed event:
//   `queue.job`  -> the BullMQ queue of its catalogue type (queueOfJob: a shared queue by kind, or
//                   send-<channel_account_id>), jobId `<tenantId>_<eventId>` (deterministic, no ':').
//   anything else (AuditWriter's `audit.<action>` included) -> Redis pub/sub channel
//                   t:<tenantId>:<eventType>, message {eventId, tenantId, type, version, data}.
// The tenant always comes from the outbox row (tenant_id), never the payload: a payload naming
// another tenant is refused. Send jobs carry their priority (BullMQ `priority`: manual before
// reminder before campaign) and run once (attempts 1): an ambiguous send is reconciled from the
// channel echo (S0-10g), never resent (owner on #63). Other jobs retry with backoff.
// Dead letter (owner 1(a) on #99): a refused event (bad version, envelope, data, tenant or type) is
// XADDed to the Redis Stream `spamkt:outbox:dead` (event_id, tenant_id, event_type, code,
// refused_at; never the payload), then marked published ("delivered to the dead letter"), so it
// cannot block the oldest-first claim. Alerting watches XLEN > 0. `make outbox-replay IDS=...`
// re-dispatches after a fix rows published in the last day (spa_relay's relay_read, 0006); older
// rows are replayed by an operator as spa_migrator (re-insert a copy of the row, new id).
// A Redis failure (dead-letter XADD included) stops the batch: earlier events are marked, the rest
// stay pending and the loop backs off. The relay never writes audit_logs and never logs payloads.
//
// Delivery is at least once. A crash after Redis accepted an event but before the batch committed
// publishes it again: pub/sub consumers deduplicate on eventId; BullMQ finds the retained job with the
// same jobId and does not add a second one. Pub/sub has no offline delivery: zero subscribers is a
// successful publish, and realtime clients resynchronize from durable storage.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  jobDataSchema,
  jobEnvelopeSchema,
  QUEUE_PREFIX,
  type QueueName,
  queueKind,
  queueOfJob,
  SEND_PRIORITY,
  type SendPriority,
} from '@spamkt/shared';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { type JobsOptions, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { DOTTED_NAME } from '../../db/schema/index.js';
import {
  type OutboxEvent,
  OutboxRelayError,
  readRelayEvents,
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
/** Send jobs never retry: a failed or ambiguous send is reconciled, not resent. */
export const SEND_JOB_OPTIONS = {
  attempts: 1,
  removeOnComplete: false,
  removeOnFail: false,
} as const satisfies JobsOptions;
/** The dead-letter stream of refused events (ids and codes only). */
export const OUTBOX_DEAD_LETTER = `${QUEUE_PREFIX}:outbox:dead`;

/** BullMQ job id of a relayed job: tenant and outbox event id, no ':' (BullMQ forbids it). */
export const relayJobId = (event: Pick<OutboxEvent, 'tenantId' | 'id'>) =>
  `${event.tenantId}_${event.id}`;
/** Pub/sub channel of a tenant's event type (tenant-data skill: every channel carries tenant_id). */
export const eventChannel = (tenantId: string, eventType: string) => `t:${tenantId}:${eventType}`;
/** The outbox_events_event_type_format CHECK's own pattern, rechecked, so no ':', '*' or space
 * from a row can reshape the channel. */
const EVENT_TYPE = new RegExp(DOTTED_NAME);

const RELAY_LOG_SPEC = {
  service: 'worker',
  messages: [
    'worker.started',
    'worker.stopped',
    'relay.event_refused',
    'relay.event_failed',
    'relay.batch_failed',
    'relay.replayed',
    'relay.replay_skipped',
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
/** Per event id: replayed, refused again (its code; the dead-letter entry stays), or skipped. */
export type ReplayOutcome = 'REPLAYED' | Refusal | 'REPLAY_NOT_DEAD' | 'REPLAY_ROW_UNAVAILABLE';
/** UUIDs compared case-insensitively. */
const same = (a: unknown, b: string) =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/** Routes claimed events to BullMQ or pub/sub over one Redis connection (owned by the caller). */
export class OutboxPublisher {
  private readonly queues = new Map<QueueName, Queue>();
  private closed = false;

  constructor(
    private readonly redis: Redis,
    private readonly logger: RelayLogger,
  ) {}

  /** A RelayPublisher: the delivered (or dead-lettered) ids, and whether Redis failed (the loop then
   * backs off). Stops before the next event once `signal` aborts (the batch timed out) or close(). */
  readonly publish = async (
    events: readonly OutboxEvent[],
    signal?: AbortSignal,
  ): Promise<RelayPublishResult & { failed: boolean }> => {
    const published: string[] = [];
    for (const event of events) {
      if (signal?.aborted || this.closed) return { published, failed: true };
      const ids = { eventId: event.id, tenantId: event.tenantId };
      const route = this.route(event);
      try {
        if (typeof route === 'string') {
          await this.deadLetter(event, route);
          this.logger.warn('relay.event_refused', { ...ids, code: route });
        } else {
          await route();
        }
        published.push(event.id);
      } catch (error) {
        this.logger.error('relay.event_failed', { ...ids, code: 'RELAY_REDIS_FAILED', err: error });
        return { published, failed: true };
      }
    }
    return { published, failed: false };
  };

  /** make outbox-replay: re-reads dead-lettered rows (spa_relay, openOutboxRelay()) and routes them
   * as publish() does; entries are deleted once delivered, kept when refused again. */
  async replay(eventIds: readonly string[]): Promise<Map<string, ReplayOutcome>> {
    const entries = new Map<string, string[]>(); // event id -> its dead-letter entry ids
    for (const [entryId, fields] of await this.redis.xrange(OUTBOX_DEAD_LETTER, '-', '+')) {
      const eventId = fields[fields.indexOf('event_id') + 1] ?? '';
      entries.set(eventId, [...(entries.get(eventId) ?? []), entryId]);
    }
    const rows = await readRelayEvents(eventIds.filter((id) => entries.has(id)));
    const outcomes = new Map<string, ReplayOutcome>();
    for (const id of eventIds) {
      const event = rows.find((row) => row.id === id);
      let outcome: ReplayOutcome = entries.has(id) ? 'REPLAY_ROW_UNAVAILABLE' : 'REPLAY_NOT_DEAD';
      const route = event && this.route(event);
      if (typeof route === 'string') outcome = route;
      else if (route) {
        await route();
        await this.redis.xdel(OUTBOX_DEAD_LETTER, ...(entries.get(id) ?? []));
        outcome = 'REPLAYED';
      }
      const fields = { eventId: id, tenantId: event?.tenantId, code: outcome };
      if (outcome === 'REPLAYED') this.logger.info('relay.replayed', fields);
      else this.logger.warn('relay.replay_skipped', fields);
      outcomes.set(id, outcome);
    }
    return outcomes;
  }

  /** Closes the queues it opened (their shared connection stays the caller's); none opens after. */
  async close(): Promise<void> {
    this.closed = true;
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
      if (!same(envelope.tenantId, event.tenantId)) return 'RELAY_TENANT_MISMATCH';
      const data = jobDataSchema(envelope.type, envelope.version)?.safeParse(envelope.data);
      if (!same(envelope.jobId, event.id) || !data?.success) return 'RELAY_JOB_INVALID';
      const queue = queueOfJob(envelope);
      const options =
        queueKind(queue) === 'send'
          ? {
              ...SEND_JOB_OPTIONS,
              priority: SEND_PRIORITY[(data.data as { priority: SendPriority }).priority],
            }
          : RELAYED_JOB_OPTIONS;
      const jobId = relayJobId(event);
      return () => this.queue(queue).add(envelope.type, envelope, { ...options, jobId });
    }
    if (!EVENT_TYPE.test(event.eventType)) return 'RELAY_TYPE_INVALID';
    if (Object.hasOwn(payload, 'tenantId') && !same(payload.tenantId, event.tenantId)) {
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

  /** Ids and codes only; event_type only when well formed (a refused type is not echoed). */
  private deadLetter(event: OutboxEvent, code: Refusal): Promise<unknown> {
    const fields = {
      event_id: event.id,
      tenant_id: event.tenantId,
      event_type: EVENT_TYPE.test(event.eventType) ? event.eventType : '',
      code,
      refused_at: new Date().toISOString(),
    };
    return this.redis.xadd(OUTBOX_DEAD_LETTER, '*', ...Object.entries(fields).flat());
  }

  private queue(name: QueueName): Queue {
    if (this.closed) throw new Error('the publisher is closed');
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
  private stopping = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    private readonly publisher: OutboxPublisher,
    private readonly logger: RelayLogger,
    private readonly options: RelayLoopOptions = {},
  ) {}

  /** Starts polling; after stop() it starts again (once the previous run has ended). */
  start(): void {
    if (this.running && !this.stopping.signal.aborted) return;
    const previous = this.running;
    const stopping = (this.stopping = new AbortController());
    this.running = (async () => {
      await previous;
      await this.run(stopping.signal);
    })();
  }

  /** Stops polling and waits for the batch in flight (bounded by the relay's publish timeout). */
  async stop(): Promise<void> {
    const running = this.running;
    this.stopping.abort();
    await running;
    if (this.running === running) this.running = undefined;
  }

  private async run(stopping: AbortSignal): Promise<void> {
    const size = this.options.batchSize ?? RELAY_BATCH_SIZE;
    const [first, max] = this.options.backoffMs ?? RELAY_BACKOFF_MS;
    let failures = 0;
    while (!stopping.aborted) {
      let failed = false;
      let full = false;
      // A batch that timed out is rolled back while its publish may still run: abort it and wait
      // for it before claiming again, so two publishes never overlap.
      const batch = new AbortController();
      let publishing: Promise<unknown> | undefined;
      try {
        const result = await relayBatch(size, async (events) => {
          const publish = this.publisher.publish(events, batch.signal);
          publishing = publish.catch(() => undefined);
          const outcome = await publish;
          failed = outcome.failed;
          return outcome;
        });
        full = result.claimed === size;
      } catch (error) {
        const code = error instanceof OutboxRelayError ? error.code : undefined;
        this.logger.error('relay.batch_failed', { code, err: error });
        batch.abort();
        await publishing;
        failed = true;
      }
      failures = failed ? failures + 1 : 0;
      const wait = failed
        ? Math.min(max, first * 2 ** Math.min(failures - 1, 20))
        : full
          ? 0
          : (this.options.idleMs ?? RELAY_IDLE_MS);
      await sleep(wait, undefined, { signal: stopping }).catch(() => undefined);
    }
  }
}
