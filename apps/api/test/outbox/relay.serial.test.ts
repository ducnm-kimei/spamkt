// S0-08c1: the outbox relay's publisher and loop (platform/outbox/relay.ts) over relayBatch, against
// the real Compose Postgres and Valkey. CLAUDE.md invariants 1, 4, 7 and 8. A serial file
// (vitest.config.ts): relayBatch claims the pending events of every tenant, so every test starts by
// draining the outbox and nothing else runs meanwhile. Redis keys are test-owned: the relayed jobs
// and the dead-letter entries are removed by id after the suite (never a FLUSH or an obliterate).
import { execFile } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { QUEUE_PREFIX, sendQueueName } from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { Queue, Worker } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  accountOfTenant,
  createChannelAccount,
} from '../../src/modules/channel/channel-account.repository.js';
import {
  type ApiConfig,
  loadApiConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  closeOutboxRelay,
  DbAccessError,
  type OutboxEvent,
  openOutboxRelay,
  RELAY_PUBLISH_TIMEOUT_MS,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import {
  createRelayLogger,
  eventChannel,
  OUTBOX_DEAD_INDEX,
  OUTBOX_DEAD_LETTER,
  OutboxPublisher,
  OutboxRelayLoop,
  type RelayAccountOwnership,
  relayJobId,
  RELAY_OWNERSHIP_BUDGET_MS,
  RELAY_OWNERSHIP_CONCURRENCY,
  relayOwnership,
  SEND_QUEUES_KEY,
} from '../../src/platform/outbox/relay.js';
import {
  createJobLogger,
  enqueue,
  type JobContext,
  type JobHandler,
  jobProcessor,
} from '../../src/platform/queue/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const SECRET = 'PAYLOAD-SENTINEL-0912345678';
const config: ApiConfig = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
const subscriber = new Redis(redisOptions(config.redis));
/** The publisher's own connection (it disconnects it on close() and reset()). */
const connect = () => redis.duplicate();
const media = new Queue('media', { connection: redisOptions(config.redis), prefix: QUEUE_PREFIX });
const jobIds: string[] = []; // relayed jobs, removed after the suite

/** Dead-letter entries of these event ids, as field maps (the stream is shared: filtered by id). */
async function deadLetters(eventIds: readonly string[]) {
  return (await redis.xrange(OUTBOX_DEAD_LETTER, '-', '+'))
    .map(([entryId, fields]) => ({
      entryId,
      fields: Object.fromEntries(fields.flatMap((v, i) => (i % 2 ? [] : [[v, fields[i + 1]]]))),
    }))
    .filter((e) => eventIds.includes(e.fields.event_id as string));
}
const deadEventIds: string[] = []; // their entries are removed after the suite

/** Captures JSON log lines (raw text too, to prove what never appears). */
function capture() {
  const lines: Record<string, unknown>[] = [];
  let raw = '';
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      raw += chunk.toString();
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      done();
    },
  });
  return { destination, lines, raw: () => raw };
}

/** Publishes nothing: marks every pending row of every tenant (this file runs alone). */
async function drain(): Promise<void> {
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) return;
  }
}

beforeAll(() => openOutboxRelay());
beforeEach(drain);
afterAll(async () => {
  await Promise.allSettled(jobIds.map((id) => media.remove(id)));
  const entries = (await deadLetters(deadEventIds)).map((e) => e.entryId);
  if (entries.length > 0) await redis.xdel(OUTBOX_DEAD_LETTER, ...entries);
  if (deadEventIds.length > 0) await redis.hdel(OUTBOX_DEAD_INDEX, ...deadEventIds);
  await media.close();
  redis.disconnect();
  subscriber.disconnect();
  await closeOutboxRelay();
  await closeDatabase();
});

/** Writes an outbox event as spa_app in the tenant's transaction (any type, version, payload). */
async function insertEvent(
  tenantId: string,
  eventType: string,
  payload: Record<string, unknown>,
  { version = 1, id = uuidv7() } = {},
): Promise<string> {
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`
      INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${eventType}, ${version}, ${JSON.stringify(payload)}::jsonb)`),
  );
  return id;
}

const outboxRow = async (tenantId: string, id: string) =>
  (
    await withTenant(tenantId, (tx) =>
      tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, id)),
    )
  )[0];

/** The event as relayBatch hands it over, read back as spa_app. */
async function eventOf(tenantId: string, id: string): Promise<OutboxEvent> {
  const row = await outboxRow(tenantId, id);
  if (!row) throw new Error('no such event');
  return {
    id,
    tenantId,
    eventType: row.eventType,
    payloadVersion: row.payloadVersion,
    payload: row.payload as Record<string, unknown>,
    createdAt: '2026-10-21T00:00:00.000000Z',
  };
}

async function enqueueMedia(tenantId: string, messageId = uuidv7()): Promise<string> {
  const { jobId } = await withTenant(tenantId, (tx) =>
    enqueue(tx, { tenantId, type: 'media.download', version: 1, data: { messageId } }),
  );
  jobIds.push(relayJobId({ tenantId, id: jobId }));
  return jobId;
}

/** A TEST-ONLY media.download handler: records what it saw, writes one branch per job (its id is the
 * job id, so a second run of the same job is a 23505, i.e. job.duplicate). */
function recordingHandler(gate?: Promise<void>) {
  const seen: { tenant: string; user: string; job: JobContext }[] = [];
  const handler: JobHandler = {
    async handle(tx, _data, job) {
      const { rows } = await tx.execute<{ tenant: string; user: string }>(
        sql`SELECT current_setting('app.tenant_id') AS tenant, current_user AS "user"`,
      );
      seen.push({ ...rows[0]!, job });
      await gate;
      await tx.insert(schema.branches).values({ id: job.jobId, tenantId: job.tenantId, name: 'b' });
    },
  };
  return { seen, handler };
}

const jobState = async (tenantId: string, id: string) =>
  (await media.getJob(relayJobId({ tenantId, id })))?.getState();

describe('relay: committed jobs reach BullMQ', () => {
  it('adds a committed job to its queue under a deterministic id; it runs once as spa_app', async () => {
    const tenantId = await createTestTenant();
    const { seen, handler } = recordingHandler();
    const processor = jobProcessor(
      'media',
      { 'media.download': { 1: handler } },
      createJobLogger('silent'),
    );
    const worker = new Worker('media', processor, {
      connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
      prefix: QUEUE_PREFIX,
    });
    const out = capture();
    const publisher = new OutboxPublisher(connect, createRelayLogger('debug', out.destination));
    try {
      const jobId = await enqueueMedia(tenantId);
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 1 });
      await eventually(async () => expect(await jobState(tenantId, jobId)).toBe('completed'));
      expect(relayJobId({ tenantId, id: jobId })).toBe(`${tenantId}_${jobId}`);
      expect(seen).toEqual([{ tenant: tenantId, user: 'spa_app', job: expect.anything() }]);
      expect(seen[0]?.job).toMatchObject({ tenantId, jobId });
      expect((await outboxRow(tenantId, jobId))?.publishedAt).not.toBeNull();
      const job = await media.getJob(relayJobId({ tenantId, id: jobId }));
      // Retained 2 days (> the 1-day replay window), so a replay finds the job id.
      expect(job?.opts).toMatchObject({
        attempts: 8,
        removeOnComplete: { age: 172_800 },
        removeOnFail: { age: 172_800 },
      });

      // Replay of a completed job (a crash after Redis accepted it, before the mark): the retained
      // job id adds nothing and the handler does not run again.
      expect(await publisher.publish([await eventOf(tenantId, jobId)])).toEqual({
        published: [jobId],
        failed: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await media.getJob(relayJobId({ tenantId, id: jobId })))?.timestamp).toBe(
        job?.timestamp,
      );
      expect(await jobState(tenantId, jobId)).toBe('completed');
      expect(seen).toHaveLength(1);
      // A second pass finds nothing pending.
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 0, published: 0 });
      expect(out.lines).toEqual([]);
    } finally {
      await worker.close();
      await publisher.close();
    }
  });

  it('enqueues the parsed envelope: ids written in upper case reach BullMQ and the handler lowercased', async () => {
    const tenantId = await createTestTenant();
    const id = uuidv7();
    const messageId = uuidv7();
    const upper = {
      tenantId: tenantId.toUpperCase(),
      type: 'media.download',
      version: 1,
      data: { messageId: messageId.toUpperCase() },
      jobId: id.toUpperCase(),
    };
    await insertEvent(tenantId, 'queue.job', upper, { id });
    jobIds.push(relayJobId({ tenantId, id }));
    const seen: unknown[] = [];
    const processor = jobProcessor(
      'media',
      { 'media.download': { 1: { handle: async (_tx, data) => void seen.push(data) } } },
      createJobLogger('silent'),
    );
    const worker = new Worker('media', processor, {
      connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
      prefix: QUEUE_PREFIX,
    });
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
    try {
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 1 });
      await eventually(() => expect(seen).toHaveLength(1));
      expect(seen).toEqual([{ messageId }]);
      expect((await media.getJob(relayJobId({ tenantId, id })))?.data).toEqual({
        tenantId,
        type: 'media.download',
        version: 1,
        data: { messageId },
        jobId: id,
      });
    } finally {
      await worker.close();
      await publisher.close();
    }
  });

  it('never relays a job whose transaction rolled back', async () => {
    const tenantId = await createTestTenant();
    let jobId = '';
    await expect(
      withTenant(tenantId, async (tx) => {
        ({ jobId } = await enqueue(tx, {
          tenantId,
          type: 'media.download',
          version: 1,
          data: { messageId: uuidv7() },
        }));
        throw new Error('business rollback');
      }),
    ).rejects.toThrow('business rollback');
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 0, published: 0 });
    await publisher.close();
    expect(await outboxRow(tenantId, jobId)).toBeUndefined();
    expect(await media.getJob(relayJobId({ tenantId, id: jobId }))).toBeUndefined();
  });

  it('a replay between publication and marking keeps one job', async () => {
    const tenantId = await createTestTenant();
    const jobId = await enqueueMedia(tenantId);
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
    // Published, then the process "crashed" before marking: the row is still pending.
    await publisher.publish([await eventOf(tenantId, jobId)]);
    expect((await outboxRow(tenantId, jobId))?.publishedAt).toBeNull();
    const first = await media.getJob(relayJobId({ tenantId, id: jobId }));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 1 });
    await publisher.close();
    expect((await outboxRow(tenantId, jobId))?.publishedAt).not.toBeNull();
    const jobs = await media.getJobs(['waiting', 'prioritized', 'delayed', 'active', 'completed']);
    expect(jobs.filter((j) => (j.data as { jobId?: string }).jobId === jobId)).toHaveLength(1);
    expect((await media.getJob(relayJobId({ tenantId, id: jobId })))?.timestamp).toBe(
      first?.timestamp,
    );
    await media.remove(relayJobId({ tenantId, id: jobId })); // no later worker may run it
  });
});

describe('relay: refused events go to the dead letter (owner 1(a) on #99)', () => {
  it('dead-letters unsupported versions, malformed or foreign jobs and bad types with ids and codes only, and marks them', async () => {
    const tenantId = await createTestTenant();
    const other = await createTestTenant();
    const envelope = (id: string, tenant = tenantId) => ({
      tenantId: tenant,
      type: 'media.download',
      version: 1,
      data: { messageId: uuidv7() },
      jobId: id,
    });
    const v2 = uuidv7();
    const foreign = uuidv7();
    const wrongId = uuidv7();
    const badData = uuidv7();
    const ids = [
      await insertEvent(tenantId, 'queue.job', envelope(v2), { version: 2, id: v2 }),
      await insertEvent(tenantId, 'queue.job', envelope(foreign, other), { id: foreign }),
      await insertEvent(tenantId, 'queue.job', envelope(uuidv7()), { id: wrongId }),
      await insertEvent(tenantId, 'queue.job', { ...envelope(uuidv7()), note: SECRET }),
      await insertEvent(tenantId, 'chat.message_received', { tenantId: other, note: SECRET }),
      await insertEvent(
        tenantId,
        'queue.job',
        { ...envelope(badData), data: { messageId: SECRET } },
        { id: badData },
      ),
    ];
    deadEventIds.push(...ids);
    const out = capture();
    const publisher = new OutboxPublisher(connect, createRelayLogger('debug', out.destination));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 6, published: 6 });
    // The outbox CHECK refuses such a type; the relay rechecks it before building a channel.
    const badType = { ...(await eventOf(tenantId, ids[4]!)), eventType: `t:${other}:x` };
    expect(await publisher.publish([badType])).toEqual({ published: [ids[4]], failed: false });
    await publisher.close();
    for (const id of ids) {
      expect((await outboxRow(tenantId, id))?.publishedAt).not.toBeNull(); // = dead-lettered
      expect(await media.getJob(relayJobId({ tenantId, id }))).toBeUndefined();
    }
    const codes = [
      'RELAY_VERSION_UNSUPPORTED',
      'RELAY_TENANT_MISMATCH',
      'RELAY_JOB_INVALID',
      'RELAY_JOB_INVALID',
      'RELAY_TENANT_MISMATCH',
      'RELAY_JOB_INVALID',
    ];
    const dead = await deadLetters(ids);
    expect(dead.map((e) => e.fields)).toEqual([
      ...ids.map((id, i) => ({
        event_id: id,
        tenant_id: tenantId,
        event_type: i === 4 ? 'chat.message_received' : 'queue.job',
        code: codes[i],
        refused_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      })),
      expect.objectContaining({ event_id: ids[4], event_type: '', code: 'RELAY_TYPE_INVALID' }),
    ]);
    expect(JSON.stringify(dead)).not.toContain(SECRET);
    expect(JSON.stringify(dead)).not.toContain(other);
    // Indexed by event id: both entries of ids[4], in order.
    expect(await redis.hget(OUTBOX_DEAD_INDEX, ids[4]!)).toBe(
      dead
        .filter((e) => e.fields.event_id === ids[4])
        .map((e) => e.entryId)
        .join(' '),
    );
    expect(out.lines.map((l) => [l.level, l.msg, l.code, l.eventId])).toEqual([
      ...ids.map((id, i) => ['warn', 'relay.event_refused', codes[i], id]),
      ['warn', 'relay.event_refused', 'RELAY_TYPE_INVALID', ids[4]],
    ]);
    expect(out.raw()).not.toContain(SECRET);
    expect(out.raw()).not.toContain(other);
    // Nothing left to claim: a refused event no longer holds up the oldest-first queue.
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 0, published: 0 });
  });

  it('marks nothing when the dead-letter XADD fails', async () => {
    const tenantId = await createTestTenant();
    const id = await insertEvent(tenantId, 'queue.job', { note: SECRET }, { version: 2 });
    const dead = new Redis({
      host: config.redis.host,
      port: 1,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    dead.on('error', () => undefined);
    const out = capture();
    const publisher = new OutboxPublisher(() => dead, createRelayLogger('debug', out.destination));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 0 });
    dead.disconnect();
    expect((await outboxRow(tenantId, id))?.publishedAt).toBeNull();
    expect(out.lines.filter((l) => l.msg !== 'redis.error').map((l) => [l.msg, l.code])).toEqual([
      ['relay.event_failed', 'RELAY_REDIS_FAILED'],
    ]);
    expect(out.raw()).not.toContain(SECRET);
  });

  it('accepts what the outbox CHECK accepts: long types, tenant ids in any case', async () => {
    const tenantId = await createTestTenant();
    const longType = `a.${'b'.repeat(200)}`;
    const ids = [
      await insertEvent(tenantId, longType, {}),
      await insertEvent(tenantId, 'chat.message_received', { tenantId: tenantId.toUpperCase() }),
    ];
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 2, published: 2 });
    await publisher.close();
    expect(await deadLetters(ids)).toEqual([]);
  });

  /** What an older build wrote: a dead-letter entry for `id`, indexed. */
  async function oldDeadLetter(id: string): Promise<void> {
    const entry = await redis.xadd(
      OUTBOX_DEAD_LETTER,
      '*',
      'event_id',
      id,
      'code',
      'RELAY_JOB_INVALID',
    );
    await redis.hset(OUTBOX_DEAD_INDEX, id, entry!);
  }

  it('make outbox-replay re-dispatches a dead-lettered event once it is accepted', async () => {
    const tenantId = await createTestTenant();
    const fixed = await enqueueMedia(tenantId);
    const refused = await insertEvent(tenantId, 'queue.job', { note: SECRET }, { version: 2 });
    const gone = uuidv7(); // a dead-letter entry whose row spa_relay cannot see
    // An older build refused `fixed` (dead letter + mark); this build accepts it.
    await relayBatch(100, async () => {
      await oldDeadLetter(fixed);
      return { published: [fixed] };
    });
    await oldDeadLetter(gone);
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 1 });
    expect(await media.getJob(relayJobId({ tenantId, id: fixed }))).toBeUndefined();
    // Dead-lettered, but its batch rolled back: still pending, so the loop's, not the replay's.
    const pending = await insertEvent(tenantId, 'chat.message_received', {});
    await oldDeadLetter(pending);
    deadEventIds.push(fixed, refused, gone, pending);

    const out = capture();
    const replaying = new OutboxPublisher(connect, createRelayLogger('info', out.destination));
    const notDead = uuidv7();
    expect(await replaying.replay([fixed, refused, gone, notDead, pending])).toEqual(
      new Map([
        [fixed, 'REPLAYED'],
        [refused, 'RELAY_VERSION_UNSUPPORTED'],
        [gone, 'REPLAY_ROW_UNAVAILABLE'],
        [notDead, 'REPLAY_NOT_DEAD'],
        [pending, 'REPLAY_STILL_PENDING'],
      ]),
    );
    const job = await media.getJob(relayJobId({ tenantId, id: fixed }));
    expect(job?.data).toMatchObject({ tenantId, jobId: fixed, type: 'media.download' });
    expect((await outboxRow(tenantId, pending))?.publishedAt).toBeNull();
    // The replayed entry is gone (stream and index); the others stay for the operator.
    const left = [refused, gone, pending];
    expect((await deadLetters([fixed, ...left])).map((e) => e.fields.event_id).sort()).toEqual(
      left.sort(),
    );
    expect(await redis.hget(OUTBOX_DEAD_INDEX, fixed)).toBeNull();
    expect(out.lines.map((l) => [l.msg, l.code])).toEqual([
      ['relay.replayed', 'REPLAYED'],
      ['relay.replay_skipped', 'RELAY_VERSION_UNSUPPORTED'],
      ['relay.replay_skipped', 'REPLAY_ROW_UNAVAILABLE'],
      ['relay.replay_skipped', 'REPLAY_NOT_DEAD'],
      ['relay.replay_skipped', 'REPLAY_STILL_PENDING'],
    ]);
    expect(out.raw()).not.toContain(SECRET);

    // --forget removes the entries of a row it cannot (or need not) replay, without reading it.
    expect(await replaying.replay([gone, refused], true)).toEqual(
      new Map([
        [gone, 'REPLAY_FORGOTTEN'],
        [refused, 'REPLAY_FORGOTTEN'],
      ]),
    );
    await replaying.close();
    await publisher.close();
    expect(await deadLetters([gone, refused])).toEqual([]);
    expect(await redis.hmget(OUTBOX_DEAD_INDEX, gone, refused)).toEqual([null, null]);
  });

  it('replay reads only the requested entries, however long the stream', async () => {
    const tenantId = await createTestTenant();
    const fixed = await enqueueMedia(tenantId);
    await relayBatch(100, async () => {
      await oldDeadLetter(fixed);
      return { published: [fixed] };
    });
    deadEventIds.push(fixed);
    const filler = redis.pipeline();
    for (let i = 0; i < 2_000; i += 1) filler.xadd(OUTBOX_DEAD_LETTER, '*', 'event_id', uuidv7());
    const fillerIds = ((await filler.exec()) ?? []).map(([, id]) => id as string);
    const conn = redis.duplicate();
    const commands: string[] = [];
    const send = conn.sendCommand.bind(conn);
    vi.spyOn(conn, 'sendCommand').mockImplementation((command, stream) => {
      commands.push(command.name.toLowerCase());
      return send(command, stream);
    });
    const replaying = new OutboxPublisher(() => conn, createRelayLogger('silent'));
    try {
      expect(await replaying.replay([fixed])).toEqual(new Map([[fixed, 'REPLAYED']]));
    } finally {
      await replaying.close();
      await redis.xdel(OUTBOX_DEAD_LETTER, ...fillerIds);
    }
    expect(commands.filter((c) => /^x(range|revrange|read|len)$/.test(c))).toEqual([]);
    expect(commands).toContain('hget');
    expect(await media.getJob(relayJobId({ tenantId, id: fixed }))).toBeDefined();
  });

  it('replay records a Redis failure for each id and carries on', async () => {
    const ids = [uuidv7(), uuidv7()];
    const dead = new Redis({
      host: config.redis.host,
      port: 1,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    const out = capture();
    const replaying = new OutboxPublisher(() => dead, createRelayLogger('info', out.destination));
    expect(await replaying.replay(ids)).toEqual(
      new Map(ids.map((id) => [id, 'REPLAY_REDIS_FAILED'])),
    );
    await replaying.close();
    const skipped = out.lines.filter((l) => l.msg === 'relay.replay_skipped');
    expect(skipped.map((l) => [l.eventId, l.code])).toEqual(
      ids.map((id) => [id, 'REPLAY_REDIS_FAILED']),
    );
    expect(skipped.every((l) => !('err' in l))).toBe(true);
  });
});

describe('make outbox-replay (the script)', () => {
  const run = promisify(execFile);
  const script = (args: string[], env: Record<string, string | undefined>) =>
    run(
      process.execPath,
      [
        '--conditions=@spamkt/source',
        '--import',
        '@swc-node/register/esm-register',
        'src/platform/outbox/replay.ts',
        ...args,
      ],
      { cwd: fileURLToPath(new URL('../..', import.meta.url)), env: env as NodeJS.ProcessEnv },
    ).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (error: { code: number; stdout: string }) => ({ code: error.code, stdout: error.stdout }),
    );
  const lines = (stdout: string) =>
    stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const env = { ...process.env, NODE_ENV: undefined }; // production rules: no NODE_ENV at all

  it('needs no NODE_ENV, prints codes only, a summary, and exits 1 unless all were replayed', async () => {
    const id = uuidv7();
    const { code, stdout } = await script([id], env);
    expect(code).toBe(1);
    expect(lines(stdout).map((l) => [l.msg, l.code])).toEqual([
      ['relay.replay_skipped', 'REPLAY_NOT_DEAD'],
      ['relay.replay_done', 'REPLAY_INCOMPLETE'],
    ]);
  });

  it('reports a Redis failure per id without error text, and bad configuration or usage as code 2', async () => {
    const id = uuidv7();
    const down = await script([id], { ...env, REDIS_PORT: '1' });
    expect(down.code).toBe(1);
    expect(down.stdout).not.toMatch(/stack|message|at .*\.ts/);
    expect(
      lines(down.stdout)
        .filter((l) => l.msg !== 'redis.error')
        .map((l) => l.code),
    ).toEqual(['REPLAY_REDIS_FAILED', 'REPLAY_INCOMPLETE']);
    const config = await script([id], { ...env, REDIS_HOST: undefined, NODE_ENV: 'development' });
    expect([config.code, lines(config.stdout).map((l) => l.code)]).toEqual([
      2,
      ['REPLAY_CONFIG_INVALID'],
    ]);
    const usage = await script(['--forget', 'not-a-uuid'], env);
    expect([usage.code, lines(usage.stdout).map((l) => l.code)]).toEqual([2, ['REPLAY_USAGE']]);
  }, 60_000);
});

/** A message.send event of tenantId for `account`, as enqueue writes it (no AccountRef check). */
async function insertSend(tenantId: string, account: string, priority = 'manual') {
  const id = uuidv7();
  const data = { messageId: uuidv7(), priority };
  const job = { tenantId, type: 'message.send', version: 1, channelAccountId: account, data };
  return insertEvent(tenantId, 'queue.job', { ...job, jobId: id }, { id });
}
/** TEST-ONLY RelayAccountOwnership: account -> owning tenant; records every call. */
function ownership(owners: Record<string, string>) {
  const calls: [string, string][] = [];
  const owns: RelayAccountOwnership = async (tenantId, account) => {
    calls.push([tenantId, account]);
    return owners[account] === tenantId;
  };
  return { owns, calls };
}
/** The queues a publisher has opened on its current connection (private state, read for tests). */
const openedQueues = (publisher: OutboxPublisher) => [
  ...((
    publisher as unknown as { connection?: { queues: Map<string, Queue> } }
  ).connection?.queues.keys() ?? []),
];
const sendQueue = (account: string) =>
  new Queue(sendQueueName(account), {
    connection: redisOptions(config.redis),
    prefix: QUEUE_PREFIX,
  });

describe('relay: send jobs (invariant 6)', () => {
  it('runs a manual send before earlier campaign sends, and never retries a send', async () => {
    const tenantId = await createTestTenant();
    const account = uuidv7();
    const name = sendQueueName(account);
    const send = (priority: string) => insertSend(tenantId, account, priority);
    const ids = [
      await send('campaign'),
      await send('campaign'),
      await send('reminder'),
      await send('manual'),
    ];
    const { owns } = ownership({ [account]: tenantId });
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'), owns);
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 4, published: 4 });
    await publisher.close();
    const queue = new Queue(name, { connection: redisOptions(config.redis), prefix: QUEUE_PREFIX });
    const order: string[] = [];
    const worker = new Worker(
      name,
      async (job) => {
        order.push((job.data as { data: { priority: string } }).data.priority);
        throw new Error('ambiguous send'); // a failed send is reconciled (S0-10g), never resent
      },
      {
        connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
        prefix: QUEUE_PREFIX,
        concurrency: 1,
      },
    );
    try {
      await eventually(() => expect(order).toHaveLength(4));
      expect(order).toEqual(['manual', 'reminder', 'campaign', 'campaign']);
      for (const id of ids) {
        const job = await queue.getJob(relayJobId({ tenantId, id }));
        await eventually(async () => expect(await job?.getState()).toBe('failed'));
        expect(job?.opts).toMatchObject({
          attempts: 1,
          removeOnComplete: { age: 172_800 },
          removeOnFail: { age: 172_800 },
        });
        expect(job?.attemptsMade).toBe(1);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(order).toHaveLength(4); // no retry
    } finally {
      await worker.close();
      await Promise.allSettled(ids.map((id) => queue.remove(relayJobId({ tenantId, id }))));
      await queue.close();
    }
  }, 60_000); // 5 waits of EVENTUALLY_MS (one, then one per job)
});

describe('relay: send account ownership (#102)', () => {
  it('dead-letters a foreign account before opening its queue; an owned one and other jobs pass', async () => {
    const tenantId = await createTestTenant();
    const other = await createTestTenant();
    const mine = uuidv7();
    const theirs = uuidv7();
    const unknown = uuidv7();
    const ids = [
      await insertSend(tenantId, theirs),
      await insertSend(tenantId, mine.toUpperCase()),
      await enqueueMedia(tenantId),
      await insertSend(tenantId, unknown),
      await insertSend(tenantId, mine), // answered from this publish's cache
      await insertSend(tenantId, theirs),
    ];
    deadEventIds.push(ids[0]!, ids[3]!, ids[5]!);
    const { owns, calls } = ownership({ [mine]: tenantId, [theirs]: other });
    const out = capture();
    const logger = createRelayLogger('debug', out.destination);
    const publisher = new OutboxPublisher(connect, logger, owns);
    const queues = [sendQueue(mine), sendQueue(theirs), sendQueue(unknown)];
    try {
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 6, published: 6 });
      // Asked once per (tenant, account) in a publish, with the row's tenant and the queue's
      // (lowercased) account.
      expect(calls).toEqual([
        [tenantId, theirs],
        [tenantId, mine],
        [tenantId, unknown],
      ]);
      expect(openedQueues(publisher).sort()).toEqual(['media', sendQueueName(mine)].sort());
      expect(await queues[0]!.getJob(relayJobId({ tenantId, id: ids[1]! }))).toBeDefined();
      expect(await queues[0]!.getJob(relayJobId({ tenantId, id: ids[4]! }))).toBeDefined();
      for (const queue of queues.slice(1)) {
        expect(await queue.getJobCounts('waiting', 'prioritized', 'delayed')).toEqual({
          waiting: 0,
          prioritized: 0,
          delayed: 0,
        });
      }
      expect(await media.getJob(relayJobId({ tenantId, id: ids[2]! }))).toBeDefined();
      const dead = await deadLetters(ids);
      expect(dead.map((e) => [e.fields.event_id, e.fields.code])).toEqual([
        [ids[0], 'RELAY_ACCOUNT_FOREIGN'],
        [ids[3], 'RELAY_ACCOUNT_FOREIGN'],
        [ids[5], 'RELAY_ACCOUNT_FOREIGN'],
      ]);
      expect(JSON.stringify(dead)).not.toContain(theirs);
      expect(out.raw()).not.toContain(theirs);
      expect(out.lines.map((l) => [l.msg, l.code, l.eventId])).toEqual([
        ['relay.event_refused', 'RELAY_ACCOUNT_FOREIGN', ids[0]],
        ['relay.event_refused', 'RELAY_ACCOUNT_FOREIGN', ids[3]],
        ['relay.event_refused', 'RELAY_ACCOUNT_FOREIGN', ids[5]],
      ]);
    } finally {
      await publisher.close();
      for (const i of [1, 4]) {
        await queues[0]!.remove(relayJobId({ tenantId, id: ids[i]! })).catch(() => undefined);
      }
      await Promise.allSettled(queues.map((queue) => queue.close()));
    }
  });

  it('only a literal true routes a send; without a provider every send is refused', async () => {
    const tenantId = await createTestTenant();
    const account = uuidv7();
    const answers: unknown[] = ['true', 1, {}, undefined, null];
    const ids: string[] = [];
    for (let i = 0; i < answers.length; i += 1) ids.push(await insertSend(tenantId, account));
    const unverified = await insertSend(tenantId, account);
    deadEventIds.push(...ids, unverified);
    let call = 0;
    const loose = (async () => answers[call++]) as unknown as RelayAccountOwnership;
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'), loose);
    const events = await Promise.all(ids.map((id) => eventOf(tenantId, id)));
    expect(await publisher.publish(events)).toEqual({ published: ids, failed: false });
    expect(openedQueues(publisher)).toEqual([]);
    await publisher.close();
    // The production worker until channel_accounts ships its provider: deny by default. publish()
    // alone marked nothing, so the five rows are claimed again with `unverified`.
    const none = new OutboxPublisher(connect, createRelayLogger('silent'));
    expect(await relayBatch(100, none.publish)).toEqual({ claimed: 6, published: 6 });
    expect(openedQueues(none)).toEqual([]);
    await none.close();
    const codes = (await deadLetters([...ids, unverified])).map((e) => e.fields.code);
    expect(codes).toEqual([
      ...answers.map(() => 'RELAY_ACCOUNT_FOREIGN'),
      ...answers.map(() => 'RELAY_ACCOUNT_UNVERIFIED'),
      'RELAY_ACCOUNT_UNVERIFIED',
    ]);
    const queue = sendQueue(account);
    expect(await queue.getJobCounts('waiting', 'prioritized')).toEqual({
      waiting: 0,
      prioritized: 0,
    });
    await queue.close();
  });

  it("an ownership error defers only that account's sends; other kinds, accounts and tenants go on", async () => {
    const tenantId = await createTestTenant();
    const other = await createTestTenant();
    const failing = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const mine = uuidv7();
    const errors: Record<string, unknown> = {
      [failing[0]!]: Object.assign(new Error(`lookup of ${failing[0]} failed`), {
        code: 'ECONNRESET',
      }),
      [failing[1]!]: new Error(SECRET),
      [failing[2]!]: new DbAccessError('TX_ABORTED'), // owns swallowed an SQL error: retryable
    };
    const calls: string[] = [];
    const owns: RelayAccountOwnership = (tenant, account) => {
      calls.push(account);
      if (account === failing[0]) throw errors[account]; // a synchronous throw too
      if (errors[account]) return Promise.reject(errors[account]);
      if (account === mine) return Promise.resolve(true);
      // The real wrapper: a table that does not exist yet (deploy ordering) is 42P01, retryable.
      return relayOwnership(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM channel_accounts_not_yet_migrated`);
        return true;
      })(tenant, account);
    };
    const deferred: string[] = [];
    for (const account of failing) deferred.push(await insertSend(tenantId, account));
    deferred.push(await insertSend(tenantId, failing[0]!)); // the same pair: asked once
    const published = [
      await insertEvent(tenantId, 'chat.message_received', { note: SECRET }),
      await enqueueMedia(tenantId),
      await insertSend(tenantId, mine),
      await insertEvent(other, 'chat.message_received', {}),
    ];
    const out = capture();
    const logger = createRelayLogger('debug', out.destination);
    const publisher = new OutboxPublisher(connect, logger, owns);
    const queue = sendQueue(mine);
    try {
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 9, published: 4 });
      expect(calls.sort()).toEqual([...failing, mine].sort());
      expect(openedQueues(publisher).sort()).toEqual(['media', sendQueueName(mine)].sort());
      for (const id of deferred) expect((await outboxRow(tenantId, id))?.publishedAt).toBeNull();
      expect((await outboxRow(tenantId, published[0]!))?.publishedAt).not.toBeNull();
      expect((await outboxRow(other, published[3]!))?.publishedAt).not.toBeNull();
      expect(await queue.getJob(relayJobId({ tenantId, id: published[2]! }))).toBeDefined();
      expect(await deadLetters([...deferred, ...published])).toEqual([]);
      const lines = out.lines.filter((l) => l.msg === 'relay.event_deferred');
      expect(lines.map((l) => [l.level, l.code, l.eventId])).toEqual(
        deferred.map((id) => ['warn', 'RELAY_OWNERSHIP_FAILED', id]),
      );
      expect(lines[0]?.err).toMatchObject({ errorType: 'RelayOwnershipError' });
      expect(out.raw()).not.toContain(SECRET);
      for (const account of failing) expect(out.raw()).not.toContain(account);

      // The provider recovers: the deferred rows are delivered on the next claim.
      const { owns: recovered } = ownership(Object.fromEntries(failing.map((a) => [a, tenantId])));
      const again = new OutboxPublisher(connect, createRelayLogger('silent'), recovered);
      expect(await relayBatch(100, again.publish)).toEqual({ claimed: 5, published: 5 });
      await again.close();
    } finally {
      await publisher.close();
      await queue.remove(relayJobId({ tenantId, id: published[2]! })).catch(() => undefined);
      await queue.close();
      for (const account of failing) {
        const q = sendQueue(account);
        await q.obliterate({ force: true }).catch(() => undefined);
        await q.close();
      }
    }
  });

  it('adds nothing when the batch is aborted while the provider answers', async () => {
    const tenantId = await createTestTenant();
    const id = await insertSend(tenantId, uuidv7());
    const batch = new AbortController();
    const owns: RelayAccountOwnership = async () => {
      batch.abort(); // the batch timed out meanwhile
      return true;
    };
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'), owns);
    const event = await eventOf(tenantId, id);
    expect(await publisher.publish([event], batch.signal)).toEqual({ published: [], failed: true });
    expect(openedQueues(publisher)).toEqual([]);
    await publisher.close();
    expect((await outboxRow(tenantId, id))?.publishedAt).toBeNull();
  });

  it('many slow checks fit the batch budget: answered pairs publish, the rest wait (no rollback)', async () => {
    const tenantId = await createTestTenant();
    const accounts = Array.from({ length: 12 }, () => uuidv7());
    const ids: string[] = [];
    for (const account of accounts) ids.push(await insertSend(tenantId, account));
    const chat = await insertEvent(tenantId, 'chat.message_received', {});
    let active = 0;
    let most = 0;
    const check = async () => {
      most = Math.max(most, (active += 1));
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      active -= 1;
      return true;
    };
    let asked: number | undefined; // the first check starts: the ownership phase begins
    const slow: RelayAccountOwnership = async () => {
      asked ??= Date.now();
      return check();
    };
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'), slow);
    // The phase ends when the first answered send is delivered (its queue is opened, private), so
    // the DB claim before and the BullMQ adds after, slow under load, are not timed with it.
    const internals = publisher as unknown as { queue: (...args: unknown[]) => unknown };
    const queue = internals.queue.bind(publisher);
    let delivering: number | undefined;
    vi.spyOn(internals, 'queue').mockImplementation((...args) => {
      delivering ??= Date.now();
      return queue(...args);
    });
    try {
      // 4 lanes of 1.2 s checks: two rounds (8 pairs) fit in the 3 s budget, the third does not.
      const result = await relayBatch(100, publisher.publish);
      expect(delivering! - asked!).toBeLessThan(RELAY_OWNERSHIP_BUDGET_MS + 1_500);
      expect(result).toEqual({ claimed: 13, published: 9 });
      expect(most).toBe(RELAY_OWNERSHIP_CONCURRENCY);
      expect((await outboxRow(tenantId, chat))?.publishedAt).not.toBeNull();
      const pending = [];
      for (const id of ids) {
        if ((await outboxRow(tenantId, id))?.publishedAt === null) pending.push(id);
      }
      expect(pending).toEqual(ids.slice(8)); // asked in claim order
    } finally {
      await publisher.close();
      for (const account of accounts) {
        const q = sendQueue(account);
        await q.obliterate({ force: true }).catch(() => undefined);
        await q.close();
      }
    }
  });

  it('a check with no answer within the budget, or before an abort, defers and backs off', async () => {
    const tenantId = await createTestTenant();
    const id = await insertSend(tenantId, uuidv7());
    const event = await eventOf(tenantId, id);
    const out = capture();
    const logger = createRelayLogger('debug', out.destination);
    const providers: RelayAccountOwnership[] = [
      () => new Promise<boolean>(() => undefined), // never answers
      // A statement slower than the budget: statement_timeout (set by relayOwnership) ends it.
      relayOwnership(async (tx) => {
        await tx.execute(sql`SELECT pg_sleep(30)`);
        return true;
      }),
    ];
    for (const owns of providers) {
      const publisher = new OutboxPublisher(connect, logger, owns);
      const started = Date.now();
      // Nothing published and a send deferred: `failed`, so the loop backs off.
      expect(await publisher.publish([event])).toEqual({ published: [], failed: true });
      expect(Date.now() - started).toBeLessThan(RELAY_OWNERSHIP_BUDGET_MS + 1_000);
      await publisher.close();
    }
    // An abort ends the wait at once (no RELAY_PUBLISH_STUCK reset of a healthy connection).
    const publisher = new OutboxPublisher(connect, logger, providers[0]);
    const started = Date.now();
    expect(await publisher.publish([event], AbortSignal.timeout(50))).toEqual({
      published: [],
      failed: true,
    });
    expect(Date.now() - started).toBeLessThan(RELAY_OWNERSHIP_BUDGET_MS);
    await publisher.close();
    expect(out.lines.map((l) => [l.msg, l.code])).toEqual(
      providers.map(() => ['relay.event_deferred', 'RELAY_OWNERSHIP_FAILED']),
    );
    expect((await outboxRow(tenantId, id))?.publishedAt).toBeNull();
    expect(await deadLetters([id])).toEqual([]);
  });

  it("make outbox-replay rechecks ownership: refused again until the account is the tenant's", async () => {
    const tenantId = await createTestTenant();
    const other = await createTestTenant();
    const account = uuidv7();
    const id = await insertSend(tenantId, account);
    deadEventIds.push(id);
    const owners: Record<string, string> = { [account]: other };
    const { owns } = ownership(owners);
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'), owns);
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 1 });
    await publisher.close();
    const queue = sendQueue(account);
    const out = capture();
    const logger = createRelayLogger('info', out.destination);
    const replay = async (provider?: RelayAccountOwnership) => {
      const replaying = new OutboxPublisher(connect, logger, provider);
      try {
        return await replaying.replay([id]);
      } finally {
        await replaying.close();
      }
    };
    try {
      // Still foreign, no provider (the script today), a failing provider: nothing is added.
      expect(await replay(owns)).toEqual(new Map([[id, 'RELAY_ACCOUNT_FOREIGN']]));
      expect(await replay()).toEqual(new Map([[id, 'RELAY_ACCOUNT_UNVERIFIED']]));
      const failing: RelayAccountOwnership = () => Promise.reject(new Error(SECRET));
      expect(await replay(failing)).toEqual(new Map([[id, 'REPLAY_OWNERSHIP_FAILED']]));
      expect(await queue.getJob(relayJobId({ tenantId, id }))).toBeUndefined();
      expect(await redis.hget(OUTBOX_DEAD_INDEX, id)).not.toBeNull(); // kept for the operator
      expect(await redis.sismember(SEND_QUEUES_KEY, sendQueueName(account))).toBe(0);
      // Fixed: the account is the tenant's; the replay adds the job and clears the entry.
      owners[account] = tenantId;
      expect(await replay(owns)).toEqual(new Map([[id, 'REPLAYED']]));
      expect(await queue.getJob(relayJobId({ tenantId, id }))).toBeDefined();
      expect(await redis.hget(OUTBOX_DEAD_INDEX, id)).toBeNull();
      // Its queue joins the discovery set, so a worker picks the replayed job up.
      expect(await redis.sismember(SEND_QUEUES_KEY, sendQueueName(account))).toBe(1);
      expect(out.lines.map((l) => [l.msg, l.code])).toEqual([
        ['relay.replay_skipped', 'RELAY_ACCOUNT_FOREIGN'],
        ['relay.replay_skipped', 'RELAY_ACCOUNT_UNVERIFIED'],
        ['relay.replay_skipped', 'REPLAY_OWNERSHIP_FAILED'],
        ['relay.replayed', 'REPLAYED'],
      ]);
      expect(out.raw()).not.toContain(SECRET);
    } finally {
      await queue.remove(relayJobId({ tenantId, id })).catch(() => undefined);
      await redis.srem(SEND_QUEUES_KEY, sendQueueName(account));
      await queue.close();
    }
  });
});

describe('relay: replay with the production provider (#114)', () => {
  /** A real Zalo account of `tenantId` (channel_accounts, as spa_app). */
  async function accountOf(tenantId: string) {
    const branchId = uuidv7();
    const createdBy = uuidv7();
    return withTenant(tenantId, async (tx) => {
      await tx.insert(schema.branches).values({ id: branchId, tenantId, name: `B ${branchId}` });
      await tx.insert(schema.users).values({
        id: createdBy,
        tenantId,
        fullName: `Owner ${createdBy}`,
        email: `${createdBy}@example.vn`,
      });
      const kind = 'zalo_personal' as const;
      const made = await createChannelAccount(tx, { tenantId, branchId, createdBy, kind }, 1);
      if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      return made.id;
    });
  }

  it("replays a dead-lettered send of the tenant's own account; a foreign one stays refused", async () => {
    const tenantId = await createTestTenant();
    const other = await createTestTenant();
    const mine = await accountOf(tenantId);
    const theirs = await accountOf(other);
    const ids = [await insertSend(tenantId, mine), await insertSend(tenantId, theirs)];
    deadEventIds.push(...ids);
    const none = new OutboxPublisher(connect, createRelayLogger('silent')); // deny by default
    expect(await relayBatch(100, none.publish)).toEqual({ claimed: 2, published: 2 });
    await none.close();
    const queues = [sendQueue(mine), sendQueue(theirs)];
    const owns = relayOwnership(accountOfTenant);
    const replaying = new OutboxPublisher(connect, createRelayLogger('silent'), owns);
    try {
      expect(await replaying.replay(ids)).toEqual(
        new Map([
          [ids[0], 'REPLAYED'],
          [ids[1], 'RELAY_ACCOUNT_FOREIGN'],
        ]),
      );
      expect(await queues[0]!.getJob(relayJobId({ tenantId, id: ids[0]! }))).toBeDefined();
      expect(await queues[1]!.getJob(relayJobId({ tenantId, id: ids[1]! }))).toBeUndefined();
    } finally {
      await replaying.close();
      await queues[0]!.remove(relayJobId({ tenantId, id: ids[0]! })).catch(() => undefined);
      await Promise.allSettled(queues.map((queue) => queue.close()));
    }
  });
});

describe('relay: the loop', () => {
  /** A stand-in publisher: confirms nothing, so every row stays pending and is claimed again. It is
   * everything the loop may call (no cast hides a missing method, #121) and counts its resets. */
  const stub = (publish: OutboxPublisher['publish']) => {
    const publisher = {
      resets: 0,
      publish,
      reset: () => void (publisher.resets += 1),
    } satisfies Pick<OutboxPublisher, 'publish' | 'reset'> & { resets: number };
    return publisher;
  };
  /** Settles once `signal` aborts, at once if it already has: stop() may land while the next batch
   * is still claiming, before publish is called (#121). An 'abort' listener added to an aborted
   * signal never fires. */
  const aborts = (signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', () => resolve(), { once: true });
    });

  it('treats a batch as full by its claimed count, not its published count', async () => {
    const tenantId = await createTestTenant();
    await insertEvent(tenantId, 'chat.message_received', {});
    await insertEvent(tenantId, 'chat.message_received', {});
    let calls = 0;
    const publisher = stub(async () => {
      calls += 1;
      return { published: [], failed: false };
    });
    const loop = new OutboxRelayLoop(publisher, createRelayLogger('silent'), {
      batchSize: 2,
      idleMs: 60_000,
    });
    loop.start();
    await eventually(() => expect(calls).toBeGreaterThan(2));
    await loop.stop();
  });

  it('restarts after stop()', async () => {
    const tenantId = await createTestTenant();
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
    const loop = new OutboxRelayLoop(publisher, createRelayLogger('silent'), { idleMs: 10 });
    loop.start();
    await loop.stop();
    loop.start();
    loop.start(); // idempotent while running
    const id = await insertEvent(tenantId, 'chat.message_received', {});
    await eventually(async () =>
      expect((await outboxRow(tenantId, id))?.publishedAt).not.toBeNull(),
    );
    await loop.stop();
    await loop.stop(); // idempotent
    const later = await insertEvent(tenantId, 'chat.message_received', {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await outboxRow(tenantId, later))?.publishedAt).toBeNull(); // stopped
    await publisher.close();
  });

  it('aborts a publish that timed out and waits for it before the next batch', async () => {
    const tenantId = await createTestTenant();
    await insertEvent(tenantId, 'chat.message_received', {});
    let active = 0;
    let overlap = false;
    const aborted: boolean[] = [];
    const publisher = stub(async (_events, signal) => {
      overlap ||= active > 0;
      active += 1;
      await aborts(signal);
      await new Promise((resolve) => setTimeout(resolve, 300)); // still busy after the abort
      aborted.push(signal?.aborted ?? false);
      active -= 1;
      return { published: [], failed: true };
    });
    const out = capture();
    const loop = new OutboxRelayLoop(publisher, createRelayLogger('debug', out.destination), {
      backoffMs: [1, 1],
    });
    loop.start();
    await vi.waitFor(() => expect(aborted).toHaveLength(2), {
      timeout: 3 * RELAY_PUBLISH_TIMEOUT_MS,
    });
    await loop.stop();
    expect(overlap).toBe(false);
    expect(aborted.length).toBeGreaterThanOrEqual(2); // a third batch may start before stop()
    expect(aborted.every(Boolean)).toBe(true);
    expect(out.lines.filter((l) => l.code === 'RELAY_PUBLISH_TIMEOUT').length).toBeGreaterThan(0);
    // Every publish settled within the grace once aborted: no healthy connection was reset.
    expect(publisher.resets).toBe(0);
    expect(out.lines.filter((l) => l.code === 'RELAY_PUBLISH_STUCK')).toEqual([]);
  }, 40_000);

  it('resets a connection whose add never settles: stop() stays bounded, the next run delivers', async () => {
    const tenantId = await createTestTenant();
    const jobId = await enqueueMedia(tenantId);
    // A "Redis" that accepts the connection and never answers: BullMQ's add never settles.
    const sockets: Socket[] = [];
    const silent = createServer((socket) => void sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const port = (silent.address() as { port: number }).port;
    const opened: Redis[] = [];
    const publisher = new OutboxPublisher(() => {
      const conn = opened.length === 0 ? new Redis({ host: '127.0.0.1', port }) : connect();
      opened.push(conn);
      return conn;
    }, createRelayLogger('silent'));
    const out = capture();
    const logger = createRelayLogger('debug', out.destination);
    const loop = new OutboxRelayLoop(publisher, logger, { graceMs: 200, backoffMs: [1, 1] });
    try {
      loop.start();
      await eventually(() => expect(sockets).toHaveLength(1));
      const stopping = Date.now();
      await loop.stop();
      expect(Date.now() - stopping).toBeLessThan(RELAY_PUBLISH_TIMEOUT_MS + 3_000);
      expect(out.lines.map((l) => [l.msg, l.code])).toEqual([
        ['relay.batch_failed', 'RELAY_PUBLISH_TIMEOUT'],
        ['relay.publisher_reset', 'RELAY_PUBLISH_STUCK'],
      ]);
      expect(out.lines[1]).not.toHaveProperty('err');
      await eventually(() => expect(opened[0]?.status).toBe('end')); // the stuck one is destroyed
      expect((await outboxRow(tenantId, jobId))?.publishedAt).toBeNull(); // rolled back
      // Started again: a new connection, the job delivered once, nothing more on the old one.
      loop.start();
      await eventually(async () =>
        expect((await outboxRow(tenantId, jobId))?.publishedAt).not.toBeNull(),
      );
      await loop.stop();
      expect(opened).toHaveLength(2);
      expect(sockets).toHaveLength(1);
      expect(await jobState(tenantId, jobId)).toBeDefined();
    } finally {
      await loop.stop();
      await publisher.close();
      for (const socket of sockets) socket.destroy();
      silent.close();
    }
  }, 60_000); // 3 waits of EVENTUALLY_MS and the bounded stop (RELAY_PUBLISH_TIMEOUT_MS + 3 s)

  it('publishes nothing once aborted or closed, and opens no queue after close()', async () => {
    const tenantId = await createTestTenant();
    const jobId = await enqueueMedia(tenantId);
    const event = await eventOf(tenantId, jobId);
    const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
    const result = await publisher.publish([event], AbortSignal.abort());
    expect(result).toEqual({ published: [], failed: true });
    await publisher.close();
    expect(await publisher.publish([event])).toEqual({ published: [], failed: true });
    expect(await media.getJob(relayJobId({ tenantId, id: jobId }))).toBeUndefined();
  });
});

describe('relay: other events go to tenant pub/sub', () => {
  it('publishes on t:<tenant>:<type> with the envelope, audit events included, and marks them', async () => {
    const tenantId = await createTestTenant();
    const other = await createTestTenant();
    const received: { channel: string; message: Record<string, unknown> }[] = [];
    const onMessage = (_pattern: string, channel: string, message: string) =>
      received.push({ channel, message: JSON.parse(message) as Record<string, unknown> });
    subscriber.on('pmessage', onMessage);
    await subscriber.psubscribe(`t:${tenantId}:*`, `t:${other}:*`);
    try {
      const thingId = uuidv7();
      const id = await insertEvent(tenantId, 'chat.message_received', { thingId });
      const audit = await new AuditWriter().recordStandalone(tenantId, {
        action: 'auth.login_failed',
        actor: { kind: 'anonymous' },
      });
      const audits = () =>
        withTenant(tenantId, async (tx) => (await tx.select().from(schema.auditLogs)).length);
      expect(await audits()).toBe(1);

      const publisher = new OutboxPublisher(connect, createRelayLogger('silent'));
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 2, published: 2 });
      await publisher.close();
      await eventually(() => expect(received).toHaveLength(2));
      expect(received).toEqual([
        {
          channel: eventChannel(tenantId, 'chat.message_received'),
          message: {
            eventId: id,
            tenantId,
            type: 'chat.message_received',
            version: 1,
            data: { thingId },
          },
        },
        {
          channel: `t:${tenantId}:audit.auth.login_failed`,
          message: expect.objectContaining({
            eventId: audit.id,
            tenantId,
            type: 'audit.auth.login_failed',
            version: 1,
          }),
        },
      ]);
      expect(received.some((r) => r.channel.includes(other))).toBe(false);
      expect((await outboxRow(tenantId, id))?.publishedAt).not.toBeNull();
      expect((await outboxRow(tenantId, audit.id))?.publishedAt).not.toBeNull();
      expect(await audits()).toBe(1); // the relay never writes audit_logs
      // A second pass publishes nothing more.
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 0, published: 0 });
    } finally {
      await subscriber.punsubscribe();
      subscriber.off('pmessage', onMessage);
    }
  });

  it('leaves events pending when Redis fails, and the loop backs off without logging payloads', async () => {
    const tenantId = await createTestTenant();
    const first = await insertEvent(tenantId, 'chat.message_received', { note: SECRET });
    const second = await insertEvent(tenantId, 'chat.message_received', { note: SECRET });
    const dead = new Redis({
      host: config.redis.host,
      port: 1,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    dead.on('error', () => undefined); // the worker's connection logs these (redis.error)
    const out = capture();
    const logger = createRelayLogger('debug', out.destination);
    const publisher = new OutboxPublisher(() => dead, logger);
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 2, published: 0 });
    const loop = new OutboxRelayLoop(publisher, logger, { idleMs: 10, backoffMs: [20, 40] });
    loop.start();
    await eventually(() =>
      expect(out.lines.filter((l) => l.msg === 'relay.event_failed').length).toBeGreaterThan(3),
    );
    await loop.stop();
    dead.disconnect();
    for (const id of [first, second]) {
      expect((await outboxRow(tenantId, id))?.publishedAt).toBeNull();
    }
    // One failure per batch: the first event fails, the second is not tried.
    const failed = out.lines.filter((l) => l.msg === 'relay.event_failed');
    expect(failed.every((l) => l.eventId === first && l.code === 'RELAY_REDIS_FAILED')).toBe(true);
    expect(failed[0]).toMatchObject({ level: 'error', tenantId, err: expect.any(Object) });
    expect(out.raw()).not.toContain(SECRET);

    // Redis back: the same events are delivered and marked.
    const working = new OutboxPublisher(connect, logger);
    expect(await relayBatch(100, working.publish)).toEqual({ claimed: 2, published: 2 });
    await working.close();
  });
});
