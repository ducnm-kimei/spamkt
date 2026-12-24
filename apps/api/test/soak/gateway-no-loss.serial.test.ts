// S2-19e: gateway to database loses nothing (CLAUDE.md invariants 4, 5, 10; tasks/S2.md S2-19,
// brainstorm D6-D8). The real session child (apps/zalo-gateway session/child.ts runChild, forked by
// path under the gateway's development loader, never imported: T10) runs with the scripted zca SDK
// of apps/zalo-gateway/src/testing/scripted-zca.ts instead of Zalo. The script delivers
// SOAK_MESSAGES (default 1000) synthetic customer messages from a state file shared by every fork.
// This test is the supervisor: it SIGKILLs child 1 at ~40 % and forks child 2 (raw PEL recovery,
// then a catch-up batch that overlaps what child 1 stored), cuts every Redis connection for 3 s at
// ~70 % (redis-fault-proxy.ts) and SIGKILLs child 2 one second into it, so child 3 recovers the
// messages that were in flight (a live child only catches those up with the 60 s probe). Any child
// that exits on its own is forked again. A CoreStreamConsumer with
// createIngestProcessor reads the same account stream throughout, also through the proxy.
// Then: every msgId has an event in the stream, exactly one `messages` row per msgId, nothing
// pending in group `core`, nothing dead-lettered; and (S2-21a) every status a child reported was
// streamed, so channel_accounts ends `disconnected` after the stop, with its status history and
// `channel_account.status_changed` outbox rows (a SIGKILLed child reports nothing: here the test is
// the supervisor, whose own end status gateway-status / supervisor tests cover).
// Serial (T4): it kills processes and cuts Redis. Keys are test-owned (fixture account stream,
// createTestStreams prefixes) and deleted after the suite; never a FLUSH. Nothing written here
// holds message content (T7): the state file has the script's parameters and cursor only.
// SOAK_OUT=<file>: counts only.
import { type ChildProcess, fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it, vi } from 'vitest';
import {
  ZALO_CORE_GROUP,
  ZALO_DEAD_LETTER_STREAM,
  ZALO_STREAM_INDEX,
  zaloCoreAttemptsKey,
  zaloEventsStreamKey,
  zaloGatewayGroup,
  zaloPinnedKey,
} from '@spamkt/shared';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  CoreStreamConsumer,
  createIngestLogger,
} from '../../src/modules/channel/inbound/core-consumer.js';
import { createIngestProcessor } from '../../src/modules/channel/inbound/ingest.js';
import {
  createStatusHandler,
  createStatusLogger,
} from '../../src/modules/channel/inbound/status-ingest.js';
import { messageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import { connection, harness } from '../support/core-ingest.js';
import { type RedisFaultProxy, startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { createTestStreams } from '../support/zalo-stream.js';

const N = Number(process.env.SOAK_MESSAGES ?? 1000);
// Child 2 is killed 1 s into the outage (~1000/INTERVAL_MS messages in flight); child 3's batch starts
// 20 % of its anchor before the cursor, so it must reach back past the cut: 0.7 * N * 0.2 > 50 + margin.
if (!Number.isSafeInteger(N) || N < 500 || N >= 1_000_000)
  throw new RangeError('SOAK_MESSAGES must be in [500, 10^6)');
const INTERVAL_MS = 20; // one scripted message per 20 ms: the kill 1 s into the outage leaves ~50 in flight
const OVERLAP = 0.2; // the catch-up batch starts 20 % before the session's start cursor
const OUTAGE_MS = 3_000;
const STAGE_MS = 120_000; // the longest wait for one stage (a kill point, the end state)
const STOP_MS = 30_000; // a stopped child's drain before it is SIGKILLed anyway
const MAX_RESTARTS = 5; // a child exiting on its own more often is a failure, not a soak
const SOAK_MS = 600_000;
const SELF_UID = '2000000000000000002'; // the spa's own uid; customers are seed × 100 + k

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const GATEWAY = join(REPO, 'apps/zalo-gateway');
const CHILD = join(GATEWAY, 'src/testing/scripted-child.ts');
// The gateway's development loader, read from its manifest as child.test.ts does (never imported).
const LOADER = (
  JSON.parse(readFileSync(join(GATEWAY, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts
  .dev!.replace(/^node /, '')
  .split(' --watch')[0]!
  .split(' ');
// The child's exit codes (apps/zalo-gateway session/worker.ts CHILD_EXIT): never restarted.
const TERMINAL_EXITS = [64, 78];

const h = harness();
const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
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

/** The script's msgId of message i (scripted-zca.ts: seed × 10^6 + i + 1). */
const msgIdOf = (seed: string, i: number) => String(BigInt(seed) * 1_000_000n + BigInt(i + 1));

type Child = {
  index: number; // 1 for the first fork
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  planned: boolean; // killed or stopped by this test: not a crash to restart
  codes: string[]; // the last log `code` values (stable vocabulary, never payload)
};

it(
  `stores ${N} scripted messages exactly once through gateway child SIGKILLs and a Redis outage`,
  async () => {
    const startedAt = Date.now();
    const f = await h.fixture();
    const account = f.channelAccountId;
    const streamKey = zaloEventsStreamKey(account);
    const proxy: RedisFaultProxy = await startRedisFaultProxy();
    cleanups.push(() => proxy.close());
    const viaProxy = () => {
      const redis = new Redis({ ...connection, host: '127.0.0.1', port: proxy.port });
      redis.on('error', () => {
        /* The outage is expected; awaited commands report failures. */
      });
      return redis;
    };
    // Every key the child may create for the account, plus its entry in the real index.
    cleanups.push(async () => {
      await h.redis.del(
        streamKey,
        `${streamKey}:attempts:${zaloGatewayGroup(account)}`,
        zaloCoreAttemptsKey(account),
        zaloPinnedKey(account),
      );
      await h.redis.srem(ZALO_STREAM_INDEX, account);
    });

    // The scripted server's state: parameters and cursor only (no message content).
    const dir = mkdtempSync(join(tmpdir(), 'gateway-soak-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const stateFile = join(dir, 'state.json');
    const seed = String(100_000_000_000 + Math.floor(Math.random() * 800_000_000_000));
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        seed,
        total: N,
        intervalMs: INTERVAL_MS,
        overlap: OVERLAP,
        startAt: startedAt,
        selfUid: SELF_UID,
        delivered: 0,
      }),
    );
    const delivered = () =>
      (JSON.parse(readFileSync(stateFile, 'utf8')) as { delivered: number }).delivered;
    const expectedIds = Array.from({ length: N }, (_, i) => msgIdOf(seed, i));

    // The supervisor's side of the IPC: one `start` (supervisorMessageSchema; saved fake credentials
    // per credentialsSchema, no quota yet), nothing else to answer for an inbound-only session.
    const scope = { tenantId: f.tenantId, channelAccountId: account };
    const start = {
      type: 'start',
      ...scope,
      account: { ...scope, kind: 'zalo_personal', selfUid: SELF_UID },
      credentials: { imei: 'scripted-imei', userAgent: 'scripted/1', cookie: [] },
      quota: null,
    };
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: String(proxy.port),
      REDIS_DB: String(connection.db),
      ...(process.env.REDIS_PASSWORD ? { REDIS_PASSWORD: process.env.REDIS_PASSWORD } : {}),
      SCRIPTED_ZCA_STATE: stateFile,
    };
    let forks = 0;
    let kills = 0;
    let restarts = 0;
    let outages = 0;
    let finished = false;
    const exits: string[] = [];
    let current: Child | null = null;
    const ipcStatuses: string[] = []; // `state:streamed` of every status a child reported
    const forkChild = (): Child => {
      forks++;
      exits.push(
        `fork${forks}@${(() => {
          try {
            return delivered();
          } catch {
            return -1;
          }
        })()}`,
      );
      const child = fork(CHILD, [f.tenantId, account], {
        cwd: GATEWAY,
        execArgv: LOADER,
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const c: Child = {
        index: forks,
        child,
        planned: false,
        codes: [],
        exited: new Promise((resolve) =>
          child.once('exit', (code, signal) => resolve({ code, signal })),
        ),
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        for (const m of chunk.toString().matchAll(/"code":"([A-Za-z0-9_]{1,64})"/g)) {
          c.codes.push(m[1]!);
          if (c.codes.length > 20) c.codes.shift();
        }
      });
      child.stderr?.resume(); // drained, never read
      child.on(
        'message',
        (m: { type?: string; status?: { state?: string }; streamed?: boolean }) => {
          // Status reports: nothing to answer, recorded to check each was streamed too.
          if (m.type === 'status') ipcStatuses.push(`${m.status?.state}:${m.streamed}`);
        },
      );
      child.on('error', () => undefined); // a send after exit; the exit handler decides
      child.once('spawn', () => child.send(start));
      void c.exited.then(({ code, signal }) => {
        exits.push(`${c.index}:${code ?? signal}:${c.codes.slice(-3).join('/')}`);
        if (c.planned || finished || current !== c) return;
        // As the supervisor: a crash or a `restart` exit is forked again, terminal/blocked never.
        if ((code !== null && TERMINAL_EXITS.includes(code)) || restarts >= MAX_RESTARTS) return;
        restarts++;
        current = forkChild();
      });
      return c;
    };
    const kill = async () => {
      const c = current!;
      c.planned = true;
      c.child.kill('SIGKILL');
      await c.exited;
      kills++;
      current = forkChild();
    };
    const reach = (share: number) =>
      vi.waitFor(
        () => {
          expect(
            exits.filter((e) => /:(64|78):/.test(e)),
            'terminal exits',
          ).toEqual([]);
          expect(
            delivered(),
            `delivered >= ${share} (exits ${exits.join(',')})`,
          ).toBeGreaterThanOrEqual(Math.ceil(N * share));
        },
        { timeout: STAGE_MS, interval: 20 },
      );

    // The core: its own index (this account only, added once the child registered it) and dead
    // letter, every connection through the proxy, running from the start to the end.
    const streamsRedis = viaProxy();
    cleanups.push(async () => streamsRedis.disconnect());
    const streams = createTestStreams(streamsRedis);
    cleanups.push(() => streams.cleanup());
    const ingest = createIngestProcessor({
      message: messageHandler,
      status: createStatusHandler(createStatusLogger('warn', h.destination)),
    });
    let processed = 0;
    const consumer = new CoreStreamConsumer({
      connect: viaProxy,
      logger: createIngestLogger('warn', h.destination),
      process: async (record) => {
        const result = await ingest(record);
        processed++;
        return result;
      },
      options: {
        indexKey: streams.indexKey,
        deadLetterKey: streams.deadLetterKey,
        consumer: `core:${uuidv7()}`,
        blockMs: 20,
        claimIdleMs: 30,
        discoverMs: 40,
        maxAttempts: 20,
      },
    });
    cleanups.push(() => consumer.stop());

    const rows = async () =>
      withTenant(f.tenantId, async (tx) => {
        const result = await tx.execute<{ n: number; ids: number }>(
          sql`SELECT count(*)::int AS n, count(DISTINCT zalo_msg_id)::int AS ids
            FROM messages WHERE channel_account_id = ${account}`,
        );
        return result.rows[0]!;
      });
    const streamEvents = async () => {
      const events = new Map<string, number>();
      for (const [, fields] of await h.redis.xrange(streamKey, '-', '+')) {
        const entry = fieldsOf(fields);
        if (entry.get('kind') !== 'event' || entry.get('event_type') !== 'message') continue;
        const id = (JSON.parse(entry.get('payload') ?? '{}') as { externalEventId?: unknown })
          .externalEventId;
        if (typeof id === 'string') events.set(id, (events.get(id) ?? 0) + 1);
      }
      return events;
    };
    const pending = async () =>
      ((await h.redis.xpending(streamKey, ZALO_CORE_GROUP)) as [number])[0];
    const coreGroup = async () => {
      const groups = (await h.redis.xinfo('GROUPS', streamKey)) as unknown[][];
      return groups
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
    };
    const newestId = async () => (await h.redis.xrevrange(streamKey, '+', '-', 'COUNT', 1))[0]?.[0];
    // 1 while the core group has not read the newest entry (the child's last status may still be unread).
    const undelivered = async () =>
      (await coreGroup())?.get('last-delivered-id') === (await newestId()) ? 0 : 1;
    const pendingDetail = async (): Promise<string> => {
      try {
        const pendingRows = (await h.redis.xpending(
          streamKey,
          ZALO_CORE_GROUP,
          '-',
          '+',
          10,
        )) as unknown as [string, string, number, number][];
        const entries = await Promise.all(
          pendingRows.map(async ([id, consumer, idle, deliveries]) => {
            const hit = (await h.redis.xrange(streamKey, id, id))[0];
            const fields = fieldsOf(hit?.[1] ?? []);
            const kind = fields.get('kind') ?? '-';
            const type = fields.get('event_type') ?? '-';
            return `${id} ${consumer} idle=${idle} deliveries=${deliveries} kind=${kind} type=${type}`;
          }),
        );
        const group = await coreGroup();
        const newest = await newestId();
        return `group last-delivered-id=${String(group?.get('last-delivered-id'))} newest=${String(newest)} entries=[${entries.join('; ')}]`;
      } catch (err) {
        return `detail unavailable: ${err instanceof Error ? err.name : 'error'}`;
      }
    };

    try {
      current = forkChild();
      await vi.waitFor(
        async () =>
          expect(await h.redis.sismember(ZALO_STREAM_INDEX, account), 'child registered').toBe(1),
        { timeout: STAGE_MS, interval: 50 },
      );
      await streams.register(account);
      consumer.start();

      await reach(0.4);
      await kill(); // SIGKILL: child 1 dies mid-stream; child 2 recovers and catches up
      await reach(0.7);
      expect(proxy.connections(), 'clients through the proxy').toBeGreaterThan(0);
      // Child 2 is killed one second into the outage: its in-flight messages never reached the stream
      // (a live child only catches those up with the 60 s probe), so child 3 must recover them from
      // the history batch, anchored near the cut.
      await Promise.all([
        proxy.outage(OUTAGE_MS),
        new Promise<void>((r) => setTimeout(r, 1000).unref()).then(() => kill()),
      ]);
      outages++;
      await vi.waitFor(() => expect(proxy.connections(), 'reconnected').toBeGreaterThan(0), {
        timeout: STAGE_MS,
      });
      await reach(1);

      // Every msgId has an event in the stream (duplicates allowed), then the child stops cleanly.
      await vi.waitFor(
        async () => {
          const events = await streamEvents();
          expect(
            expectedIds.filter((id) => !events.has(id)),
            `msgIds without an event (exits ${exits.join(',')}, forks ${forks}, state ${readFileSync(stateFile, 'utf8')}, have ${events.size})`,
          ).toEqual([]);
        },
        { timeout: STAGE_MS, interval: 200 },
      );
      const last = current!;
      last.planned = true;
      last.child.send({ type: 'stop', ...scope });
      const stopped = await Promise.race([
        last.exited,
        new Promise<null>((r) => setTimeout(() => r(null), STOP_MS).unref()),
      ]);
      if (stopped === null) last.child.kill('SIGKILL');
      await last.exited;
      finished = true;

      await vi.waitFor(
        async () => {
          expect(await rows(), 'rows').toEqual({ n: N, ids: N });
          expect(await undelivered(), 'undelivered').toBe(0);
          const p = await pending();
          expect(p, p === 0 ? 'pending' : `pending (${await pendingDetail()})`).toBe(0);
        },
        { timeout: STAGE_MS, interval: 200 },
      );

      // The end state, measured first (SOAK_OUT), asserted after.
      const events = await streamEvents();
      const ownDead = async (key: string) =>
        (await h.redis.xrange(key, `${startedAt}-0`, '+')).filter(
          ([, fields]) => fieldsOf(fields).get('channel_account_id') === account,
        ).length;
      const dead =
        (await ownDead(ZALO_DEAD_LETTER_STREAM)) + (await ownDead(streams.deadLetterKey));
      const ids = await withTenant(f.tenantId, async (tx) =>
        (
          await tx.execute<{ zalo_msg_id: string }>(
            sql`SELECT zalo_msg_id FROM messages WHERE channel_account_id = ${account}`,
          )
        ).rows
          .map((r) => r.zalo_msg_id)
          .sort(),
      );
      const summary = {
        messages: N,
        forks,
        kills,
        outages,
        streamEvents: [...events.values()].reduce((a, b) => a + b, 0),
        rows: (await rows()).n,
        pending: await pending(),
        dead,
        ms: Date.now() - startedAt,
      };
      const out = process.env.SOAK_OUT;
      if (out) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, `${JSON.stringify({ ...summary, restarts, processed }, null, 2)}\n`);
      }

      expect(
        exits.filter((e) => /:(64|78):/.test(e)),
        'terminal exits',
      ).toEqual([]);
      const pendingNote = summary.pending === 0 ? '' : await pendingDetail();
      expect(summary, pendingNote).toMatchObject({
        messages: N,
        rows: N,
        pending: 0,
        dead: 0,
        outages: 1,
      });
      expect(summary.kills).toBeGreaterThanOrEqual(1);
      expect(summary.forks).toBeGreaterThanOrEqual(3);
      expect(summary.streamEvents).toBeGreaterThanOrEqual(N);
      expect(expectedIds.filter((id) => !events.has(id))).toEqual([]);
      expect(ids).toEqual([...expectedIds].sort());

      // S2-21a: the child's statuses reached the core through the stream, the stop's last.
      expect(ipcStatuses).toContain('connected:true');
      expect(ipcStatuses.at(-1)).toBe('disconnected:true');
      await vi.waitFor(
        async () => {
          const status = await withTenant(f.tenantId, async (tx) => {
            const r = await tx.execute<{ state: string; history: number; outbox: number }>(sql`
              SELECT session_state AS state,
                (SELECT count(*)::int FROM channel_account_status_events
                  WHERE channel_account_id = ${account} AND to_state = 'connected') AS history,
                (SELECT count(*)::int FROM outbox_events
                  WHERE event_type = 'channel_account.status_changed'
                    AND payload->>'channelAccountId' = ${account}) AS outbox
              FROM channel_accounts WHERE id = ${account}`);
            return r.rows[0]!;
          });
          expect(status.state).toBe('disconnected');
          // At least the first and the last fork connected; each change has its outbox row.
          expect(status.history).toBeGreaterThanOrEqual(2);
          expect(status.outbox).toBeGreaterThanOrEqual(4);
        },
        { timeout: STAGE_MS, interval: 200 },
      );
    } finally {
      finished = true;
      const c = current as Child | null;
      if (c && c.child.exitCode === null && c.child.signalCode === null) {
        c.planned = true;
        c.child.kill('SIGKILL');
        await c.exited;
      }
    }
  },
  SOAK_MS,
);
