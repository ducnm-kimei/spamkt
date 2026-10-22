// The outbox relay's database access (S0-08a2; CLAUDE.md invariants 1, 4 and 8, tenant-data skill).
// spa_relay is the one documented exception to withTenant: it reads pending outbox_events of every
// tenant and marks them published, nothing else (migration 0006 policies and grants). This module is
// the only code that connects as spa_relay. It keeps its pool, clients and SQL private and offers one
// narrow operation, relayBatch(): claim a bounded batch, hand validated rows to a publisher, mark the
// ones the publisher confirms, all in one transaction; plus readRelayEvents() for the dead-letter
// replay (read only). Nothing here takes SQL, table names or columns from its caller.
//
// Delivery is at least once: a row is marked only after the publisher confirmed it, inside the
// transaction that holds its row lock. A crash between publication and COMMIT leaves it pending, so
// it is published again later with the same id; consumers deduplicate on that id.
import pg from 'pg';
import { z } from 'zod';
import { type AppLogger, createLogger, LOG } from '@spamkt/logger';
import { DatabaseConfigError, loadRelayDatabaseConfig } from '../config/database.js';
import { sqlStateOf, tenantIdSchema } from './internal.js';

const MESSAGES = {
  RELAY_CLOSED: 'the outbox relay is not open',
  RELAY_CONFIG_INVALID: 'the outbox relay database configuration (DB_* variables) is invalid',
  RELAY_LIMIT_INVALID: `relayBatch requires an integer limit from 1 to 100`,
  RELAY_ROW_INVALID: 'a claimed outbox row failed validation; the batch was rolled back',
  RELAY_PUBLISH_FAILED: 'the publisher failed; the batch was rolled back and stays pending',
  RELAY_PUBLISH_TIMEOUT: 'the publisher did not settle in time; the batch was rolled back',
  RELAY_RESULT_INVALID: 'the publisher returned ids outside the batch; the batch was rolled back',
  RELAY_MARK_MISMATCH: 'not every published row could be marked; the batch was rolled back',
  RELAY_COMMIT_FAILED: 'the batch transaction did not commit; nothing was marked published',
  RELAY_DB_FAILED: 'an outbox relay database operation failed; the batch was rolled back',
} as const;

/**
 * Stable `code`, plus the SQLSTATE for RELAY_DB_FAILED. The message is fixed text: never SQL,
 * parameters, driver text, payloads or credentials. No `cause` is attached, so logging the error
 * (inspect, JSON) cannot leak the original.
 */
export class OutboxRelayError extends Error {
  override readonly name = 'OutboxRelayError';
  constructor(
    readonly code: keyof typeof MESSAGES,
    readonly sqlState?: string,
  ) {
    super(MESSAGES[code]);
  }
}

/** Largest batch relayBatch accepts: row locks are held while the publisher runs. */
export const RELAY_BATCH_MAX = 100;
/** How long the publisher may take before the batch is rolled back (locks released). */
export const RELAY_PUBLISH_TIMEOUT_MS = 10_000;

/** spa_relay pool settings (no credentials). Small: one relay loop, plus room for a second batch. */
export const RELAY_POOL_SETTINGS = {
  application_name: 'spamkt-outbox-relay',
  max: 2,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  keepAlive: true,
  // Server side, sent at connect time. The idle-in-transaction bound exceeds the publish timeout,
  // so a hung process cannot hold row locks for long either.
  statement_timeout: 5_000,
  lock_timeout: 2_000,
  idle_in_transaction_session_timeout: RELAY_PUBLISH_TIMEOUT_MS + 20_000,
  // Client side, for a server or network that stops answering.
  query_timeout: 10_000,
} as const;

/** A committed, pending outbox event as handed to the publisher. */
export interface OutboxEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly eventType: string;
  readonly payloadVersion: number;
  readonly payload: Readonly<Record<string, unknown>>;
  /** created_at exactly as stored, in UTC with microseconds: `2026-10-21T03:04:05.123456Z` (the
   * format of audit-writer's createdAt). A string: a Date would drop the microseconds. */
  readonly createdAt: string;
}

/** Ids of the events the publisher delivered; only these are marked published. */
export interface RelayPublishResult {
  readonly published: readonly string[];
}

export type RelayPublisher = (events: readonly OutboxEvent[]) => Promise<RelayPublishResult>;

export interface RelayBatchResult {
  readonly claimed: number;
  readonly published: number;
}

// Oldest first across all tenants, (created_at, id), so one busy tenant cannot starve the others
// (a tenant-leading order would always serve the lowest tenant id first). SKIP LOCKED: a concurrent
// relay takes other rows instead of waiting for or duplicating these. FOR NO KEY UPDATE, not FOR
// UPDATE: the relay never changes a key, so audit_logs' foreign key checks (FOR KEY SHARE on the
// event) are not blocked while a batch is being published. Served by the partial index
// outbox_events_relay_claim_idx (created_at, id) WHERE published_at IS NULL (migration 0006; the
// plan is asserted in outbox-relay.serial.test.ts).
// created_at goes out as exact text under another name, so ORDER BY still sorts by the column.
const CLAIM_SQL = `SELECT id, tenant_id, event_type, payload_version, payload,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc
  FROM outbox_events WHERE published_at IS NULL
  ORDER BY created_at, id LIMIT $1 FOR NO KEY UPDATE SKIP LOCKED`;
// Each row by (tenant_id, id), and only while still pending (the relay policy requires it anyway).
// published_at is always the server clock, never a value from the caller: statement_timestamp(), not
// now(). now() is the transaction start, which can precede the created_at of a row committed after
// BEGIN but before the claim, and the relay policy refuses published_at < created_at (0006).
const MARK_SQL = `UPDATE outbox_events o SET published_at = statement_timestamp()
  FROM unnest($1::uuid[], $2::uuid[]) AS m(tenant_id, id)
  WHERE o.tenant_id = m.tenant_id AND o.id = m.id AND o.published_at IS NULL`;

// The rows of given ids, read only. The relay_read policy (0006) shows pending rows and those
// published in the last day; older rows are invisible here (replay them as spa_migrator).
const READ_SQL = `SELECT id, tenant_id, event_type, payload_version, payload,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc,
    published_at IS NULL AS pending
  FROM outbox_events WHERE id = ANY($1::uuid[]) ORDER BY created_at, id`;

const limitSchema = z.number().int().min(1).max(RELAY_BATCH_MAX);
const rowSchema = z
  .object({
    id: z.uuid(),
    tenant_id: tenantIdSchema,
    event_type: z.string().min(1),
    payload_version: z.number().int().positive(),
    payload: z.record(z.string(), z.unknown()),
    created_at_utc: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
  })
  .transform((r): OutboxEvent =>
    Object.freeze({
      id: r.id,
      tenantId: r.tenant_id,
      eventType: r.event_type,
      payloadVersion: r.payload_version,
      payload: r.payload,
      createdAt: r.created_at_utc,
    }),
  );
const resultSchema = z.object({ published: z.array(z.string()) });

let pool: pg.Pool | undefined;
let open = false;
let relayLogger: AppLogger | undefined;
const inFlight = new Set<Promise<unknown>>();

function getPool(): pg.Pool {
  if (!open) throw new OutboxRelayError('RELAY_CLOSED');
  if (!pool) {
    let config: ReturnType<typeof loadRelayDatabaseConfig>;
    try {
      config = loadRelayDatabaseConfig();
    } catch (error) {
      // Its message names the variables only, but relayBatch rejects with OutboxRelayError alone.
      if (error instanceof DatabaseConfigError) throw new OutboxRelayError('RELAY_CONFIG_INVALID');
      throw error;
    }
    // Named fields: only what the config defines reaches pg. The password is a function (never in
    // logs or JSON), which pg calls on each connect.
    pool = new pg.Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      ...RELAY_POOL_SETTINGS,
    });
    // An idle client can fail (Postgres restarts); without a listener that crashes the process.
    pool.on('error', (error: Error & { code?: unknown }) => {
      const logger = relayLogger ?? createLogger('error', process.stderr);
      logger.error(LOG.dbIdleError, {
        pool: 'relay',
        code: typeof error.code === 'string' ? error.code : undefined,
      });
    });
  }
  return pool;
}

/** Allows relayBatch; the pool connects lazily on the first batch. */
export function openOutboxRelay(logger?: AppLogger): void {
  open = true;
  relayLogger = logger;
}

/**
 * Refuses new batches, waits for the ones in flight (bounded by the publish timeout and the query
 * timeouts), then ends their pool. The module state is reset before the first await, as in
 * closeDatabase: an openOutboxRelay meanwhile gets a fresh pool, never the one being ended.
 * Idempotent; openOutboxRelay allows batches again.
 */
export async function closeOutboxRelay(): Promise<void> {
  open = false;
  const current = pool;
  pool = undefined;
  relayLogger = undefined;
  await Promise.allSettled([...inFlight]);
  await current?.end();
}

/**
 * Claims up to `limit` pending outbox events of any tenant, passes them to `publish` and marks the
 * ids it returns as published, in one spa_relay transaction. With no pending row the publisher is
 * not called. Rejects with OutboxRelayError, after rolling back so that nothing is marked:
 *   RELAY_CLOSED, RELAY_LIMIT_INVALID, RELAY_CONFIG_INVALID  before any database access;
 *   RELAY_ROW_INVALID      a claimed row does not match the outbox contract;
 *   RELAY_PUBLISH_FAILED / RELAY_PUBLISH_TIMEOUT  the publisher threw or took too long;
 *   RELAY_RESULT_INVALID   the result is malformed or names an id that was not in the batch;
 *   RELAY_MARK_MISMATCH    fewer rows were marked than published (should never happen: we hold
 *                          their locks);
 *   RELAY_COMMIT_FAILED    COMMIT answered ROLLBACK (the transaction had been aborted);
 *   RELAY_DB_FAILED        any database or connection error (only its SQLSTATE is kept).
 */
export function relayBatch(limit: number, publish: RelayPublisher): Promise<RelayBatchResult> {
  if (!limitSchema.safeParse(limit).success) {
    return Promise.reject(new OutboxRelayError('RELAY_LIMIT_INVALID'));
  }
  let p: pg.Pool;
  try {
    p = getPool();
  } catch (error) {
    return Promise.reject(sanitize(error));
  }
  const batch = runBatch(p, limit, publish);
  inFlight.add(batch);
  return batch.finally(() => inFlight.delete(batch));
}

/** The outbox events of `ids` (at most RELAY_BATCH_MAX UUIDs) visible to spa_relay, oldest first,
 * each with whether it is still pending: the dead-letter replay re-reads refused rows with it.
 * Rejects with OutboxRelayError. */
export async function readRelayEvents(
  ids: readonly string[],
): Promise<(OutboxEvent & { pending: boolean })[]> {
  if (!z.array(z.uuid()).max(RELAY_BATCH_MAX).safeParse(ids).success) {
    throw new OutboxRelayError('RELAY_LIMIT_INVALID');
  }
  try {
    const { rows } = await getPool().query(READ_SQL, [ids]);
    return rows.map((row: { pending?: unknown }) => {
      const parsed = rowSchema.safeParse(row);
      if (!parsed.success) throw new OutboxRelayError('RELAY_ROW_INVALID');
      return { ...parsed.data, pending: row.pending !== false };
    });
  } catch (error) {
    throw sanitize(error);
  }
}

async function runBatch(
  p: pg.Pool,
  limit: number,
  publish: RelayPublisher,
): Promise<RelayBatchResult> {
  let client: pg.PoolClient;
  try {
    client = await p.connect();
  } catch (error) {
    throw sanitize(error);
  }
  // pg-pool drops its listener while a client is checked out; a dying backend must not crash us.
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken ??= error;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const claimed = (await client.query(CLAIM_SQL, [limit])).rows as unknown[];
    const events: OutboxEvent[] = [];
    for (const row of claimed) {
      const parsed = rowSchema.safeParse(row);
      if (!parsed.success) throw new OutboxRelayError('RELAY_ROW_INVALID');
      events.push(parsed.data);
    }
    let published: OutboxEvent[] = [];
    if (events.length > 0) {
      const ids = await publishWithin(publish, Object.freeze(events));
      const byId = new Map(events.map((e) => [e.id, e]));
      if (!ids.every((id) => byId.has(id))) throw new OutboxRelayError('RELAY_RESULT_INVALID');
      published = [...new Set(ids)].map((id) => byId.get(id) as OutboxEvent);
    }
    if (published.length > 0) {
      const marked = await client.query(MARK_SQL, [
        published.map((e) => e.tenantId),
        published.map((e) => e.id),
      ]);
      if (marked.rowCount !== published.length) {
        throw new OutboxRelayError('RELAY_MARK_MISMATCH');
      }
    }
    // An aborted transaction answers COMMIT with ROLLBACK (no error): then nothing was marked.
    const commit = await client.query('COMMIT');
    if (commit.command !== 'COMMIT') throw new OutboxRelayError('RELAY_COMMIT_FAILED');
    return { claimed: events.length, published: published.length };
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: Error) => {
      broken ??= rollbackError;
    });
    throw sanitize(error);
  } finally {
    client.removeListener('error', onError);
    client.release(broken); // an error destroys the client instead of reusing it
  }
}

async function publishWithin(
  publish: RelayPublisher,
  events: readonly OutboxEvent[],
): Promise<readonly string[]> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new OutboxRelayError('RELAY_PUBLISH_TIMEOUT')),
      RELAY_PUBLISH_TIMEOUT_MS,
    );
  });
  let result: unknown;
  try {
    result = await Promise.race([
      Promise.resolve()
        .then(() => publish(events))
        .catch(() => {
          throw new OutboxRelayError('RELAY_PUBLISH_FAILED');
        }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
  const parsed = resultSchema.safeParse(result);
  if (!parsed.success) throw new OutboxRelayError('RELAY_RESULT_INVALID');
  return parsed.data.published;
}

/** OutboxRelayError as is; anything else (driver, connection) becomes RELAY_DB_FAILED. */
function sanitize(error: unknown): OutboxRelayError {
  if (error instanceof OutboxRelayError) return error;
  return new OutboxRelayError('RELAY_DB_FAILED', sqlStateOf(error));
}
