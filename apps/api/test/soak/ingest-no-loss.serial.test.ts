// S2-19d: core ingest loses nothing and duplicates nothing (CLAUDE.md invariant 4, tasks/S2.md
// S2-19, brainstorm D6-D8). SOAK_MESSAGES (default 1000) customer messages enter through FakeChannel
// into the account's stream, each twice, plus an overlapping catch-up batch of 20 % already injected
// (same externalEventId), with one raw record per message. The production worker runs in child
// processes (ingest-process.ts): A is SIGKILLed at ~30 % of the rows, B takes over, every Redis
// connection is cut for 3 s at ~50 % (redis-fault-proxy.ts), B is SIGKILLed at ~70 %, C finishes.
// Then: exactly one `messages` row per message, nothing pending or undelivered in group `core`,
// nothing dead-lettered, one `channel_events_raw` row per raw stream entry, one conversation per
// thread, exactly one `message.received` outbox event per message.
// Serial (T4): the children's relay claims every tenant's outbox, and the test kills processes and
// cuts Redis. Redis keys are test-owned (createTestStreams prefixes, the fixture account's stream),
// deleted after the suite; never a FLUSH. Nothing written here holds message content (T7).
// SOAK_OUT=<file>: counts only. SOAK_EXTERNAL_RESTART=1 (phase f, from the host): at ~50 % write
// .test-tmp/s2-19/redis-restart.request and wait for .test-tmp/s2-19/redis-restart.done instead of
// the proxy outage; without it those files are never touched.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { type SQL, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it, vi } from 'vitest';
import { type InboundMessage, ZALO_CORE_GROUP, zaloEventsStreamKey } from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { connection, harness, message } from '../support/core-ingest.js';
import { type IngestWorker, spawnIngestWorker } from '../support/ingest-process.js';
import { type RedisFaultProxy, startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { createTestStreams } from '../support/zalo-stream.js';

const N = Number(process.env.SOAK_MESSAGES ?? 1000);
if (!Number.isSafeInteger(N) || N < 50) throw new RangeError('SOAK_MESSAGES must be >= 50');
const THREADS = 5; // user threads (customers) the messages are spread over
const CATCH_UP = Math.floor(N * 0.2); // overlapping catch-up batch, re-injected at 50 %
const LAG = 10; // the second copy of message i follows the first copy of message i + LAG
const WINDOW = Math.max(50, Math.floor(N / 5)); // injection stays at most this far ahead of rows
const OUTAGE_MS = 3_000;
const STAGE_MS = 120_000; // the longest wait for one stage (a kill point, the end state)
const RESTART_MS = 120_000; // the host's real Redis restart (SOAK_EXTERNAL_RESTART=1)
const SOAK_MS = 600_000;
const RESTART_DIR = join(
  fileURLToPath(new URL('../../../../', import.meta.url)),
  '.test-tmp/s2-19',
);

const h = harness();
const workers: IngestWorker[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  try {
    for (const w of workers.splice(0)) await w.kill();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});

const fieldsOf = (fields: string[]) =>
  new Map(
    Array.from({ length: fields.length / 2 }, (_, i): [string, string] => [
      fields[2 * i]!,
      fields[2 * i + 1]!,
    ]),
  );

/** At ~50 %: the proxy outage, or (phase f) a real Redis restart run by the host. */
async function redisRestart(proxy: RedisFaultProxy): Promise<void> {
  if (process.env.SOAK_EXTERNAL_RESTART !== '1') return proxy.outage(OUTAGE_MS);
  const done = join(RESTART_DIR, 'redis-restart.done');
  mkdirSync(RESTART_DIR, { recursive: true });
  rmSync(done, { force: true });
  writeFileSync(join(RESTART_DIR, 'redis-restart.request'), `${new Date().toISOString()}\n`);
  await vi.waitFor(() => expect(existsSync(done), 'redis-restart.done').toBe(true), {
    timeout: RESTART_MS,
    interval: 250,
  });
}

it(
  `stores ${N} messages exactly once through duplicates, catch-up, two worker SIGKILLs and a Redis outage`,
  async () => {
    const startedAt = Date.now();
    const f = await h.fixture();
    const account = f.channelAccountId;
    const streamKey = zaloEventsStreamKey(account);
    const proxy = await startRedisFaultProxy();
    cleanups.push(() => proxy.close());
    const viaProxy = new Redis({ ...connection, host: '127.0.0.1', port: proxy.port });
    viaProxy.on('error', () => {
      /* Appends are retried below; the outage is expected. */
    });
    cleanups.push(async () => viaProxy.disconnect());
    // Its own index (this account only) and dead letter, written through the proxy.
    const streams = createTestStreams(viaProxy);
    cleanups.push(() => streams.cleanup());
    await streams.register(account);
    const scope = { tenantId: f.tenantId, channelAccountId: account, kind: f.kind };
    const rawRefs = new Map<string, { id: string; appendId: string }>();
    const fake = new FakeChannel();
    await fake.start(scope);
    fake.onEvent(async (event) => {
      if (event.type !== 'message') return;
      await streams.appendEvent(scope, event, rawRefs.get(event.externalEventId) ?? null);
    });

    const run = uuidv7();
    const threads = Array.from({ length: THREADS }, (_, k) => `uid-soak-${run}-${k}`);
    const batch: InboundMessage[] = Array.from({ length: N }, (_, i) => {
      const thread = threads[i % THREADS]!;
      return message(f, { threadId: thread, senderUid: thread, senderName: `soak-${i % THREADS}` });
    });

    const rows = async () =>
      withTenant(f.tenantId, async (tx) => {
        const result = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM messages WHERE channel_account_id = ${account}`,
        );
        return result.rows[0]!.n;
      });
    const until = (count: number) =>
      vi.waitFor(
        async () => expect(await rows(), `rows >= ${count}`).toBeGreaterThanOrEqual(count),
        {
          timeout: STAGE_MS,
          interval: 100,
        },
      );

    let injected = 0;
    let appendRetries = 0;
    let kills = 0;
    let outages = 0;
    let stopped = false; // set when the test ends: the injector stops instead of retrying
    // A gateway retries an append that Redis did not confirm (it may have landed: a duplicate).
    async function retrying(work: () => Promise<unknown>) {
      const deadline = Date.now() + STAGE_MS;
      for (;;) {
        try {
          await work();
          return;
        } catch (error) {
          if (stopped || Date.now() > deadline) throw error;
          appendRetries++;
          await sleep(100);
        }
      }
    }
    const deliver = async (m: InboundMessage) => {
      await retrying(() => fake.inject(m));
      injected++;
    };
    const appendRaw = (m: InboundMessage) =>
      retrying(async () => {
        const envelope = { listener: 'message', payload: { data: { msgId: m.externalEventId } } };
        rawRefs.set(m.externalEventId, await streams.appendRaw(scope, envelope));
      });
    async function inject() {
      for (let i = 0; i < N; i++) {
        // Paced to ingest (at most WINDOW ahead of the rows), so kills and the outage hit appends.
        const deadline = Date.now() + STAGE_MS;
        while (i % 25 === 0 && i - (await rows()) > WINDOW) {
          if (stopped) return;
          if (Date.now() > deadline) throw new Error(`INJECTION_STALLED at ${i}`);
          await sleep(50);
        }
        if (stopped) return;
        await appendRaw(batch[i]!);
        await deliver(batch[i]!);
        if (i >= LAG) await deliver(batch[i - LAG]!);
        if (i === Math.floor(N / 2))
          for (let j = i + 1 - CATCH_UP; j <= i; j++) await deliver(batch[j]!); // catch-up overlap
      }
      for (let j = N - LAG; j < N; j++) await deliver(batch[j]!);
    }
    const startWorker = async () => {
      const w = spawnIngestWorker({
        redisPort: proxy.port,
        indexKey: streams.indexKey,
        deadLetterKey: streams.deadLetterKey,
      });
      workers.push(w);
      await w.ready;
      return w;
    };

    let injecting: Promise<void> | undefined;
    try {
      const a = await startWorker();
      injecting = inject();
      injecting.catch(() => {
        /* Awaited below; a stage wait may fail first. */
      });
      await until(Math.ceil(N * 0.3));
      await a.kill(); // SIGKILL: worker A dies mid-stream
      kills++;
      const b = await startWorker();
      await until(Math.ceil(N * 0.5));
      expect(proxy.connections(), 'clients through the proxy').toBeGreaterThan(0);
      await redisRestart(proxy); // proxy.outage(OUTAGE_MS) unless the host restarts Redis
      outages++;
      await vi.waitFor(() => expect(proxy.connections(), 'reconnected').toBeGreaterThan(0), {
        timeout: STAGE_MS,
      });
      await until(Math.ceil(N * 0.7));
      await b.kill(); // SIGKILL: worker B dies mid-stream
      kills++;
      await startWorker(); // C runs to the end
      await injecting;

      const pending = async () =>
        ((await h.redis.xpending(streamKey, ZALO_CORE_GROUP)) as [number])[0];
      const undelivered = async () => {
        const groups = (await h.redis.xinfo('GROUPS', streamKey)) as unknown[][];
        const core = groups
          .map(
            (g) =>
              new Map(
                Array.from({ length: g.length / 2 }, (_, i): [unknown, unknown] => [
                  g[2 * i],
                  g[2 * i + 1],
                ]),
              ),
          )
          .find((g) => g.get('name') === ZALO_CORE_GROUP);
        const last = (await h.redis.xrevrange(streamKey, '+', '-', 'COUNT', 1))[0]?.[0];
        return core?.get('last-delivered-id') === last ? 0 : 1;
      };
      await vi.waitFor(
        async () => {
          expect(await rows(), 'rows').toBe(N);
          expect(await pending(), 'pending').toBe(0);
          expect(await undelivered(), 'undelivered').toBe(0);
        },
        { timeout: STAGE_MS, interval: 200 },
      );

      // The end state, measured first (SOAK_OUT), asserted after.
      const dead = (await h.redis.xrange(streams.deadLetterKey, '-', '+')).filter(
        ([, fields]) => fieldsOf(fields).get('channel_account_id') === account,
      ).length;
      const rawIds = (await h.redis.xrange(streamKey, '-', '+'))
        .filter(([, fields]) => fieldsOf(fields).get('kind') === 'raw')
        .map(([id]) => id)
        .sort();
      const db = await withTenant(f.tenantId, async (tx) => {
        const one = async <T extends Record<string, unknown>>(query: SQL) =>
          (await tx.execute<T>(query)).rows;
        return {
          messages: (
            await one<{ rows: number; ids: number }>(sql`SELECT count(*)::int AS rows,
              count(DISTINCT zalo_msg_id)::int AS ids FROM messages WHERE channel_account_id = ${account}`)
          )[0]!,
          repeated: await one<{ zalo_msg_id: string }>(sql`SELECT zalo_msg_id FROM messages
            WHERE channel_account_id = ${account} GROUP BY zalo_msg_id HAVING count(*) > 1`),
          zaloIds: (
            await one<{ zalo_msg_id: string }>(sql`SELECT zalo_msg_id FROM messages
              WHERE channel_account_id = ${account}`)
          )
            .map((r) => r.zalo_msg_id)
            .sort(), // sorted here: the database collation may order punctuation differently
          raw: (
            await one<{ stream_id: string }>(sql`SELECT stream_id FROM channel_events_raw
              WHERE channel_account_id = ${account}`)
          )
            .map((r) => r.stream_id)
            .sort(),
          rawRepeated: await one<{ stream_id: string }>(sql`SELECT stream_id FROM channel_events_raw
            WHERE channel_account_id = ${account}
            GROUP BY tenant_id, channel_account_id, stream_id, stream_at HAVING count(*) > 1`),
          conversations: (
            await one<{ n: number; threads: number }>(sql`SELECT count(*)::int AS n,
              count(DISTINCT (thread_type, thread_id))::int AS threads
              FROM conversations WHERE channel_account_id = ${account}`)
          )[0]!,
          // message.received carries messageId (message.repository.ts insertMessage).
          notOnce: await one<{ id: string; n: number }>(sql`SELECT m.id, count(o.id)::int AS n
            FROM messages m LEFT JOIN outbox_events o
              ON o.event_type = 'message.received' AND o.payload->>'messageId' = m.id::text
            WHERE m.channel_account_id = ${account} GROUP BY m.id HAVING count(o.id) <> 1`),
          received: (
            await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM outbox_events
              WHERE event_type = 'message.received' AND payload->>'conversationId' IN
                (SELECT id::text FROM conversations WHERE channel_account_id = ${account})`)
          )[0]!.n,
        };
      });
      const summary = {
        messages: N,
        injected,
        duplicates: injected - N,
        kills,
        outages,
        rows: db.messages.rows,
        pending: await pending(),
        dead,
        ms: Date.now() - startedAt,
      };
      const out = process.env.SOAK_OUT;
      if (out) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, `${JSON.stringify({ ...summary, appendRetries }, null, 2)}\n`);
      }

      expect(summary).toMatchObject({ rows: N, pending: 0, dead: 0, kills: 2, outages: 1 });
      expect(summary.duplicates).toBeGreaterThanOrEqual(N + CATCH_UP);
      expect(db.messages).toEqual({ rows: N, ids: N });
      expect(db.repeated).toEqual([]);
      expect(db.zaloIds).toEqual(batch.map((m) => m.externalEventId).sort());
      expect(rawIds.length).toBeGreaterThanOrEqual(N);
      expect(db.raw).toEqual(rawIds);
      expect(db.rawRepeated).toEqual([]);
      expect(db.conversations).toEqual({ n: THREADS, threads: THREADS });
      expect(db.notOnce).toEqual([]);
      expect(db.received).toBe(N);
    } finally {
      stopped = true;
      await injecting?.catch(() => undefined);
      for (const w of workers.splice(0)) await w.kill();
    }
  },
  SOAK_MS,
);
