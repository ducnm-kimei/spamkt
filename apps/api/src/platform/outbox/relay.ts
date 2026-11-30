// The outbox relay loop and its publisher (S0-08c1; CLAUDE.md invariants 1, 4, 6, 7 and 8), run by the
// worker role (S0-08c2). The loop polls relayBatch() (spa_relay, platform/db) and hands each claimed
// batch to OutboxPublisher, which routes every committed event:
//   `queue.job`  -> the BullMQ queue of its catalogue type (queueOfJob: a shared queue by kind, or
//                   send-<channel_account_id>), jobId `<tenantId>_<eventId>` (no ':'), with the
//                   parsed (lowercased) envelope and data.
//   anything else (AuditWriter's `audit.<action>` included) -> Redis pub/sub channel
//                   t:<tenantId>:<eventType>, message {eventId, tenantId, type, version, data}.
// The tenant always comes from the outbox row (tenant_id), never the payload: a payload naming
// another tenant is refused. Send jobs carry their priority (manual before reminder before
// campaign) and run once (attempts 1): an ambiguous send is reconciled from the channel echo
// (S0-10g), never resent (owner on #63). Other jobs retry with backoff.
// Send ownership (#102): before a send queue is opened or a job added, the injected
// RelayAccountOwnership must answer for (row tenant, the queue's account). `true` routes the job,
// `false` dead-letters RELAY_ACCOUNT_FOREIGN. Without a provider every send is dead-lettered
// RELAY_ACCOUNT_UNVERIFIED: deny by default until channel_accounts ships a trusted AccountOwnership
// (relayOwnership runs it as spa_app in withTenant; spa_relay gains no table); the worker warns at
// startup. Each batch asks once per (tenant, account), RELAY_OWNERSHIP_CONCURRENCY at a time, all
// within RELAY_OWNERSHIP_BUDGET_MS (or until the batch aborts), before publishing anything, so the
// checks never make the batch time out. An error or a missing answer is never a refusal: that
// pair's events stay pending (relay.event_deferred) and are asked again on a later claim, while the
// rest of the batch (other kinds, accounts and tenants) is published. A batch that published nothing
// and deferred some backs off. The replay script installs no provider today, so it refuses every
// send event (RELAY_ACCOUNT_UNVERIFIED) until one is wired there too (#114). The send processor's
// own check (#97) stays as the second defence.
// Dead letter (owner 1(a) on #99): a refused event (bad version, envelope, data, tenant, type or
// account) is XADDed to the Redis Stream `spamkt:outbox:dead` (event_id, tenant_id, event_type,
// code, refused_at; never the payload) and indexed by event id in the hash `spamkt:outbox:dead:index`,
// then marked published, so it cannot block the oldest-first claim. Alerting watches XLEN > 0.
// `make outbox-replay IDS="<id> ..."` re-dispatches, after the fix, rows published in the last day
// (spa_relay's relay_read, 0006); IDS="--forget <id> ..." only removes their entries. An older row:
// as spa_migrator, copy it under a new id (a queue.job copy also needs the new jobId), then forget
// the old id:
//   BEGIN; SELECT set_config('app.tenant_id', '<tenant>', true);
//   INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
//   SELECT '<new uuidv7>', tenant_id, event_type, payload_version, CASE event_type WHEN 'queue.job'
//     THEN jsonb_set(payload, '{jobId}', '"<new uuidv7>"') ELSE payload END
//   FROM outbox_events WHERE id = '<old id>'; COMMIT;
// A Redis failure (dead letter included) stops the batch: earlier events are marked, the rest stay
// pending and the loop backs off. A publish still stuck after its batch timed out is abandoned with
// its connection (reset). The relay never writes audit_logs and never logs payloads.
//
// Delivery is at least once. A crash after Redis accepted an event but before the batch committed
// publishes it again: pub/sub consumers deduplicate on eventId; BullMQ finds the retained job with
// the same jobId and adds nothing. Jobs are retained 2 days, beyond both that redelivery and the
// 1-day replay window. Pub/sub has no offline delivery: zero subscribers is a successful publish,
// and realtime clients resynchronize from durable storage.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  accountOfQueue,
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  jobDataSchema,
  jobEnvelopeSchema,
  QUEUE_PREFIX,
  type QueueName,
  queueOfJob,
  SEND_PRIORITY,
  sendPriorityOfJob,
} from '@spamkt/shared';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { type JobsOptions, Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { DOTTED_NAME } from '../../db/schema/index.js';
import {
  type OutboxEvent,
  OutboxRelayError,
  readRelayEvents,
  relayBatch,
  type RelayPublishResult,
  withTenant,
} from '../db/index.js';
import type { AccountOwnership } from '../queue/index.js';

/** Events claimed per batch (row locks are held while they are published). */
export const RELAY_BATCH_SIZE = 50;
/** Pause after a batch that was not full: the polling interval when the outbox is idle. */
export const RELAY_IDLE_MS = 500;
/** Backoff after a failed batch: doubles from the first value up to the second. */
export const RELAY_BACKOFF_MS = [1_000, 30_000] as const;
/** How long a timed-out batch's publish may still take before its connection is reset. */
export const RELAY_STUCK_GRACE_MS = 5_000;

/** Kept 2 days (seconds), longer than redelivery and the 1-day replay window: a replayed event
 * finds its jobId and adds nothing. */
const RETAINED = { removeOnComplete: { age: 172_800 }, removeOnFail: { age: 172_800 } } as const;
/** Options of every relayed job. */
export const RELAYED_JOB_OPTIONS = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 5_000 },
  ...RETAINED,
} as const satisfies JobsOptions;
/** Send jobs never retry: a failed or ambiguous send is reconciled, not resent. */
export const SEND_JOB_OPTIONS = { attempts: 1, ...RETAINED } as const satisfies JobsOptions;
/** The dead-letter stream of refused events (ids and codes only), and its event id index. */
export const OUTBOX_DEAD_LETTER = `${QUEUE_PREFIX}:outbox:dead`;
export const OUTBOX_DEAD_INDEX = `${OUTBOX_DEAD_LETTER}:index`;
/** The set of send queues the workers discover (worker.module.ts, read at start and every 30 s): a
 * replayed send job adds its queue, so a worker that never routed that account still runs it. */
export const SEND_QUEUES_KEY = `${QUEUE_PREFIX}:send:queues`;
// XADD, then append the entry id to the event's index field (space separated), atomically.
const DEAD_LETTER_SCRIPT = `local entry = redis.call('XADD', KEYS[1], '*', unpack(ARGV, 2))
local known = redis.call('HGET', KEYS[2], ARGV[1])
redis.call('HSET', KEYS[2], ARGV[1], known and (known .. ' ' .. entry) or entry)
return entry`;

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
    'worker.ownership_missing',
    'worker.media_disabled',
    'worker.customer_export_disabled',
    'relay.event_refused',
    'relay.event_deferred',
    'relay.event_failed',
    'relay.batch_failed',
    'relay.publisher_reset',
    'relay.replayed',
    'relay.replay_skipped',
    'relay.replay_done',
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
  | 'RELAY_TENANT_MISMATCH'
  | 'RELAY_ACCOUNT_FOREIGN'
  | 'RELAY_ACCOUNT_UNVERIFIED';
type Delivery = () => Promise<unknown>;
/** An accepted event: its delivery, and for a send job the (tenant, account) to prove first. */
type Plan = { readonly deliver: Delivery; readonly owner?: Owner; readonly queue?: QueueName };
type Owner = readonly [tenantId: string, channelAccountId: string];
const ownerKey = ([tenantId, account]: Owner) => `${tenantId}:${account}`;
/** Per event id: replayed or forgotten (entries deleted), refused again (its code), or skipped. */
export type ReplayOutcome =
  | 'REPLAYED'
  | 'REPLAY_FORGOTTEN'
  | Refusal
  | `REPLAY_${'NOT_DEAD' | 'STILL_PENDING' | 'ROW_UNAVAILABLE' | 'DB_FAILED' | 'REDIS_FAILED' | 'OWNERSHIP_FAILED'}`;

/** Whether channelAccountId is a Zalo account of tenantId (the trusted provider of send routing).
 * Only `true` routes the job, `false` refuses it; an error or no answer defers it (see the header). */
export type RelayAccountOwnership = (
  tenantId: string,
  channelAccountId: string,
) => Promise<boolean>;
/** All ownership checks of one batch end within this, well inside RELAY_PUBLISH_TIMEOUT_MS. */
export const RELAY_OWNERSHIP_BUDGET_MS = 3_000;
/** Checks of one batch in flight at once (spa_app connections it may hold). */
export const RELAY_OWNERSHIP_CONCURRENCY = 4;
/** The AccountOwnership of enqueue and the send processor, run as spa_app in withTenant(tenantId),
 * its statements bounded by the budget server side. */
export const relayOwnership =
  (owns: AccountOwnership): RelayAccountOwnership =>
  (tenantId, channelAccountId) =>
    withTenant(tenantId, async (tx) => {
      const ms = String(RELAY_OWNERSHIP_BUDGET_MS);
      await tx.execute(sql`SELECT set_config('statement_timeout', ${ms}, true)`);
      return owns(tx, channelAccountId);
    });
const OWNERSHIP_DEADLINE = new Error('the account ownership check ran out of time or was aborted');
/** No answer for a (tenant, account): its cause is the provider's error or OWNERSHIP_DEADLINE. */
class RelayOwnershipError extends Error {
  override readonly name = 'RelayOwnershipError';
  constructor(cause: unknown) {
    super('the account ownership check gave no answer', { cause });
  }
}
/** A Redis connection of the publisher and the queues opened on it. */
type Connection = { readonly redis: Redis; readonly queues: Map<QueueName, Queue> };
/** UUIDs compared case-insensitively. */
const same = (a: unknown, b: string) =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/** Routes claimed events to BullMQ or pub/sub over a Redis connection it owns: `connect` opens one
 * (lazily, again after reset()); reset() and close() disconnect it. */
export class OutboxPublisher {
  private connection: Connection | undefined;
  private closed = false;

  constructor(
    private readonly connect: () => Redis,
    private readonly logger: RelayLogger,
    /** Send jobs are refused (RELAY_ACCOUNT_UNVERIFIED) without it. */
    private readonly ownership?: RelayAccountOwnership,
  ) {}

  /** A RelayPublisher: the delivered (or dead-lettered) ids, and whether the batch failed (Redis, or
   * nothing published while sends were deferred: the loop then backs off). Stops before the next
   * event once `signal` aborts or close(). It keeps the connection it started on: after a reset() it
   * never writes to the new one. */
  readonly publish = async (
    events: readonly OutboxEvent[],
    signal?: AbortSignal,
  ): Promise<RelayPublishResult & { failed: boolean }> => {
    const published: string[] = [];
    const c = this.closed ? undefined : this.current();
    if (!c) return { published, failed: true };
    const plans = events.map((event) => this.plan(event, c));
    const owners = new Map<string, Owner>();
    for (const plan of plans) {
      if (typeof plan !== 'string' && plan.owner) owners.set(ownerKey(plan.owner), plan.owner);
    }
    const answers = await this.ask(owners, signal);
    let deferred = 0;
    for (const [i, event] of events.entries()) {
      if (signal?.aborted || this.closed) return { published, failed: true };
      const ids = { eventId: event.id, tenantId: event.tenantId };
      let plan = plans[i]!;
      if (typeof plan !== 'string' && plan.owner) {
        const answer = answers.get(ownerKey(plan.owner));
        if (answer === false) plan = 'RELAY_ACCOUNT_FOREIGN';
        else if (answer !== true) {
          // Left pending, retried on a later claim; the rest of the batch goes on.
          deferred += 1;
          this.logger.warn('relay.event_deferred', {
            ...ids,
            code: 'RELAY_OWNERSHIP_FAILED',
            err: answer ?? new RelayOwnershipError(OWNERSHIP_DEADLINE),
          });
          continue;
        }
      }
      try {
        if (typeof plan === 'string') {
          await this.deadLetter(c, event, plan);
          this.logger.warn('relay.event_refused', { ...ids, code: plan });
        } else {
          await plan.deliver();
        }
        published.push(event.id);
      } catch (error) {
        this.logger.error('relay.event_failed', { ...ids, code: 'RELAY_REDIS_FAILED', err: error });
        return { published, failed: true };
      }
    }
    return { published, failed: deferred > 0 && published.length === 0 };
  };

  /** make outbox-replay: per id, finds its dead-letter entries (index field), re-reads a published
   * row (spa_relay; a pending one is the loop's) and routes it as publish() does, then deletes the
   * entries; `forget` only deletes them. An error is recorded for its id alone. */
  async replay(eventIds: readonly string[], forget = false): Promise<Map<string, ReplayOutcome>> {
    const outcomes = new Map<string, ReplayOutcome>();
    for (const id of eventIds) {
      let outcome: ReplayOutcome;
      let tenantId: string | undefined;
      try {
        const c = this.current();
        const entries = (await c.redis.hget(OUTBOX_DEAD_INDEX, id))?.split(' ') ?? [];
        const [row] = entries.length > 0 && !forget ? await readRelayEvents([id]) : [];
        tenantId = row?.tenantId;
        let route: Plan | ReplayOutcome | undefined =
          row && !row.pending ? this.plan(row, c) : undefined;
        if (route && typeof route !== 'string' && route.owner) {
          const key = ownerKey(route.owner);
          const answer = (await this.ask(new Map([[key, route.owner]]))).get(key);
          if (answer !== true) {
            route = answer === false ? 'RELAY_ACCOUNT_FOREIGN' : 'REPLAY_OWNERSHIP_FAILED';
          }
        }
        if (entries.length === 0) outcome = 'REPLAY_NOT_DEAD';
        else if (row?.pending) outcome = 'REPLAY_STILL_PENDING';
        else if (typeof route === 'string') outcome = route;
        else if (!forget && !route) outcome = 'REPLAY_ROW_UNAVAILABLE';
        else {
          if (route) await route.deliver();
          const tx = c.redis.multi();
          // A send job reaches a worker only once its queue is in the discovery set.
          if (route?.owner && route.queue) tx.sadd(SEND_QUEUES_KEY, route.queue);
          await tx
            .xdel(OUTBOX_DEAD_LETTER, ...entries)
            .hdel(OUTBOX_DEAD_INDEX, id)
            .exec();
          outcome = forget ? 'REPLAY_FORGOTTEN' : 'REPLAYED';
        }
      } catch (error) {
        outcome = error instanceof OutboxRelayError ? 'REPLAY_DB_FAILED' : 'REPLAY_REDIS_FAILED';
      }
      const fields = { eventId: id, tenantId, code: outcome };
      if (outcome === 'REPLAYED' || outcome === 'REPLAY_FORGOTTEN') {
        this.logger.info('relay.replayed', fields);
      } else this.logger.warn('relay.replay_skipped', fields);
      outcomes.set(id, outcome);
    }
    return outcomes;
  }

  /** Destroys the connection (its pending commands reject) and drops its queues; the next publish
   * opens a new one. */
  reset(): void {
    const c = this.connection;
    this.connection = undefined;
    for (const queue of c?.queues.values() ?? []) void queue.close().catch(() => undefined);
    c?.redis.disconnect();
    c?.redis.stream?.destroy(); // a peer that never answers would keep a graceful close open
  }

  /** Closes the queues and the connection; nothing opens after. */
  async close(): Promise<void> {
    this.closed = true;
    const c = this.connection;
    this.connection = undefined;
    await Promise.allSettled([...(c?.queues.values() ?? [])].map((queue) => queue.close()));
    c?.redis.disconnect();
  }

  private current(): Connection {
    if (this.closed) throw new Error('the publisher is closed');
    if (!this.connection) {
      const redis = this.connect();
      redis.on('error', (error: unknown) => this.logger.warn('redis.error', { err: error }));
      this.connection = { redis, queues: new Map() };
    }
    return this.connection;
  }

  /** An event's refusal, or its delivery (no queue is opened until it runs). */
  private plan(event: OutboxEvent, c: Connection): Plan | Refusal {
    const payload = event.payload;
    if (event.eventType === JOB_EVENT_TYPE) {
      if (event.payloadVersion !== JOB_ENVELOPE_VERSION) return 'RELAY_VERSION_UNSUPPORTED';
      const envelope = jobEnvelopeSchema.safeParse(payload).data;
      if (!envelope) return 'RELAY_JOB_INVALID';
      if (!same(envelope.tenantId, event.tenantId)) return 'RELAY_TENANT_MISMATCH';
      const data = jobDataSchema(envelope.type, envelope.version)?.safeParse(envelope.data);
      if (!same(envelope.jobId, event.id) || !data?.success) return 'RELAY_JOB_INVALID';
      const job = { ...envelope, data: data.data as Record<string, unknown> };
      const queue = queueOfJob(job);
      const account = accountOfQueue(queue);
      if (account !== undefined && !this.ownership) return 'RELAY_ACCOUNT_UNVERIFIED';
      // Every send job runs at its priority (staff chat before campaigns); none is unranked.
      const priority = sendPriorityOfJob(job);
      if (account !== undefined && priority === undefined) return 'RELAY_JOB_INVALID';
      const options =
        account !== undefined && priority !== undefined
          ? { ...SEND_JOB_OPTIONS, priority: SEND_PRIORITY[priority] }
          : RELAYED_JOB_OPTIONS;
      const jobId = relayJobId(event);
      const deliver = () => this.queue(c, queue).add(job.type, job, { ...options, jobId });
      return account === undefined
        ? { deliver }
        : { deliver, owner: [event.tenantId, account], queue };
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
    return {
      deliver: () => c.redis.publish(eventChannel(event.tenantId, event.eventType), message),
    };
  }

  /** The provider's answer per (tenant, account), asked once each, RELAY_OWNERSHIP_CONCURRENCY at a
   * time, all within RELAY_OWNERSHIP_BUDGET_MS and before `signal` aborts. A pair with no answer
   * maps to its RelayOwnershipError, or is missing (never asked before the deadline). */
  private async ask(owners: ReadonlyMap<string, Owner>, signal?: AbortSignal) {
    const answers = new Map<string, boolean | RelayOwnershipError>();
    const ownership = this.ownership;
    if (!ownership || owners.size === 0) return answers;
    const budget = AbortSignal.timeout(RELAY_OWNERSHIP_BUDGET_MS);
    const deadline = signal ? AbortSignal.any([signal, budget]) : budget;
    const todo = [...owners];
    const next = async () => {
      for (let item = todo.shift(); item && !deadline.aborted; item = todo.shift()) {
        const [key, [tenantId, account]] = item;
        answers.set(
          key,
          await this.owns(ownership, tenantId, account, deadline).then(
            (answer) => answer === true,
            (error: unknown) => new RelayOwnershipError(error),
          ),
        );
      }
    };
    const lanes = Math.min(RELAY_OWNERSHIP_CONCURRENCY, todo.length);
    await Promise.all(Array.from({ length: lanes }, next));
    return answers;
  }

  /** The provider's answer, or a rejection once `deadline` aborts (the call itself is abandoned). */
  private async owns(
    ownership: RelayAccountOwnership,
    tenantId: string,
    account: string,
    deadline: AbortSignal,
  ): Promise<unknown> {
    let onAbort = (): void => undefined;
    try {
      return await new Promise((resolve, reject) => {
        onAbort = () => reject(OWNERSHIP_DEADLINE);
        if (deadline.aborted) onAbort();
        deadline.addEventListener('abort', onAbort, { once: true });
        Promise.resolve()
          .then(() => ownership(tenantId, account))
          .then(resolve, reject);
      });
    } finally {
      deadline.removeEventListener('abort', onAbort);
    }
  }

  /** Ids and codes only; event_type only when well formed (a refused type is not echoed). */
  private deadLetter(c: Connection, event: OutboxEvent, code: Refusal): Promise<unknown> {
    const fields = {
      event_id: event.id,
      tenant_id: event.tenantId,
      event_type: EVENT_TYPE.test(event.eventType) ? event.eventType : '',
      code,
      refused_at: new Date().toISOString(),
    };
    const args = [event.id, ...Object.entries(fields).flat()];
    return c.redis.eval(DEAD_LETTER_SCRIPT, 2, OUTBOX_DEAD_LETTER, OUTBOX_DEAD_INDEX, ...args);
  }

  private queue(c: Connection, name: QueueName): Queue {
    let queue = c.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: c.redis, prefix: QUEUE_PREFIX });
      queue.on('error', () => undefined); // the connection's own listener logs Redis errors
      c.queues.set(name, queue);
    }
    return queue;
  }
}

export interface RelayLoopOptions {
  readonly batchSize?: number;
  readonly idleMs?: number;
  readonly backoffMs?: readonly [first: number, max: number];
  readonly graceMs?: number;
}

/** Polls relayBatch until stop(): no pause after a full batch, RELAY_IDLE_MS otherwise, an
 * exponential backoff after a failure. Requires openOutboxRelay(). stop() aborts the batch in flight
 * and waits for it: at most the publish timeout plus the grace (RELAY_STUCK_GRACE_MS). */
export class OutboxRelayLoop {
  private stopping = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    private readonly publisher: Pick<OutboxPublisher, 'publish' | 'reset'>,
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
      // for it, bounded, before claiming again. One still stuck then loses its connection (reset):
      // it can never write to the next one, so two publishes never overlap on a connection.
      const batch = new AbortController();
      const signal = AbortSignal.any([stopping, batch.signal]);
      let publishing: Promise<unknown> | undefined;
      try {
        const result = await relayBatch(size, async (events) => {
          const publish = this.publisher.publish(events, signal);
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
        const grace = sleep(this.options.graceMs ?? RELAY_STUCK_GRACE_MS, false, { ref: false });
        if (publishing && !(await Promise.race([publishing.then(() => true), grace]))) {
          this.logger.warn('relay.publisher_reset', { code: 'RELAY_PUBLISH_STUCK' });
          this.publisher.reset();
        }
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
