// S3-15a (US-PUSH-03, brainstorm §3.1; CLAUDE.md invariants 4, 5, 10; definition-of-done §5): the
// live flag crosses the real seam. The real session child (apps/zalo-gateway session/child.ts
// runChild, forked by path under the gateway's development loader as gateway-no-loss does, never
// imported) runs with the scripted zca SDK (apps/zalo-gateway/src/testing/scripted-zca.ts), never
// Zalo. The script starts with DELIVERED messages already "delivered" before this session, so the
// `old_messages` batch at connect carries messages the session never saw live; the rest arrive on
// the `message` listener. A real CoreStreamConsumer + createIngestProcessor stores them. Then, for
// every msgId: exactly one `messages` row and one `message.received` outbox row whose `live` is true
// iff the FIRST raw entry of that msgId in the account stream came from the `message` listener (the
// core keeps the first copy: dedupe unchanged). No SIGKILL, no Redis cut (gateway-no-loss covers
// those). Keys are test-owned and deleted after the suite; never a FLUSH. Nothing written here holds
// real content: the state file has the script's parameters and cursor only.
import { type ChildProcess, fork } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it, vi } from 'vitest';
import {
  ZALO_CORE_GROUP,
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
import { createTestStreams } from '../support/zalo-stream.js';

const N = 30; // scripted messages in all
const DELIVERED = 10; // delivered before the session: only the connect catch-up brings them
const INTERVAL_MS = 50;
const STAGE_MS = 60_000; // below the gateway's 60 s probe: one catch-up batch, at connect
const STOP_MS = 30_000;
const SELF_UID = '2000000000000000002';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const GATEWAY = join(REPO, 'apps/zalo-gateway');
const CHILD = join(GATEWAY, 'src/testing/scripted-child.ts');
const LOADER = (
  JSON.parse(readFileSync(join(GATEWAY, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts
  .dev!.replace(/^node /, '')
  .split(' --watch')[0]!
  .split(' ');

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
const msgIdOf = (seed: string, i: number) => String(BigInt(seed) * 1_000_000n + BigInt(i + 1));

it(
  'message.received.live follows the listener of the first raw copy, child process to outbox',
  async () => {
    const startedAt = Date.now();
    const f = await h.fixture();
    const account = f.channelAccountId;
    const streamKey = zaloEventsStreamKey(account);
    cleanups.push(async () => {
      await h.redis.del(
        streamKey,
        `${streamKey}:attempts:${zaloGatewayGroup(account)}`,
        zaloCoreAttemptsKey(account),
        zaloPinnedKey(account),
      );
      await h.redis.srem(ZALO_STREAM_INDEX, account);
    });

    const dir = mkdtempSync(join(tmpdir(), 'gateway-live-'));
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
        overlap: 1, // the connect batch reaches back to message 0
        startAt: startedAt,
        selfUid: SELF_UID,
        delivered: DELIVERED,
      }),
    );
    const expectedIds = Array.from({ length: N }, (_, i) => msgIdOf(seed, i));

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
      REDIS_HOST: connection.host,
      REDIS_PORT: String(connection.port),
      REDIS_DB: String(connection.db),
      ...(process.env.REDIS_PASSWORD ? { REDIS_PASSWORD: process.env.REDIS_PASSWORD } : {}),
      SCRIPTED_ZCA_STATE: stateFile,
    };

    const streams = createTestStreams(h.redis);
    cleanups.push(() => streams.cleanup());
    const ingest = createIngestProcessor({
      message: messageHandler,
      status: createStatusHandler(createStatusLogger('warn', h.destination)),
    });
    const consumer = new CoreStreamConsumer({
      connect: () => new Redis(connection),
      logger: createIngestLogger('warn', h.destination),
      process: (record) => ingest(record),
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

    const child: ChildProcess = fork(CHILD, [f.tenantId, account], {
      cwd: GATEWAY,
      execArgv: LOADER,
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.on('error', () => undefined);
    child.once('spawn', () => child.send(start));
    try {
      await vi.waitFor(
        async () =>
          expect(await h.redis.sismember(ZALO_STREAM_INDEX, account), 'child registered').toBe(1),
        { timeout: STAGE_MS, interval: 50 },
      );
      await streams.register(account);
      consumer.start();

      const rows = () =>
        withTenant(f.tenantId, async (tx) => {
          const r = await tx.execute<{ id: string; live: boolean | null; events: number }>(sql`
            SELECT m.zalo_msg_id AS id, bool_or((o.payload->>'live')::boolean) AS live,
              count(o.id)::int AS events
            FROM messages m LEFT JOIN outbox_events o ON o.event_type = 'message.received'
              AND o.payload->>'messageId' = m.id::text
            WHERE m.channel_account_id = ${account} GROUP BY m.id, m.zalo_msg_id`);
          return r.rows;
        });
      await vi.waitFor(
        async () => {
          expect((await rows()).map((r) => r.id).sort()).toEqual([...expectedIds].sort());
          expect(((await h.redis.xpending(streamKey, ZALO_CORE_GROUP)) as [number])[0]).toBe(0);
        },
        { timeout: STAGE_MS, interval: 200 },
      );

      // The listener of each msgId's first raw entry, in stream order.
      const firstListener = new Map<string, string>();
      for (const [, fields] of await h.redis.xrange(streamKey, '-', '+')) {
        const entry = fieldsOf(fields);
        if (entry.get('kind') !== 'raw') continue;
        const raw = JSON.parse(entry.get('payload') ?? '{}') as {
          listener?: string;
          payload?: { data?: { msgId?: unknown } };
        };
        const id = raw.payload?.data?.msgId;
        if (typeof id === 'string' && typeof raw.listener === 'string' && !firstListener.has(id))
          firstListener.set(id, raw.listener);
      }

      const stored = await rows();
      expect(stored).toHaveLength(N);
      for (const r of stored) {
        expect(r.events, `one message.received for ${r.id}`).toBe(1);
        expect(firstListener.has(r.id), `a raw entry for ${r.id}`).toBe(true);
        expect(r.live, `live of ${r.id}`).toBe(firstListener.get(r.id) === 'message');
      }
      expect(stored.filter((r) => r.live === true).length).toBeGreaterThanOrEqual(1);
      expect(stored.filter((r) => r.live === false).length).toBeGreaterThanOrEqual(1);
      // The messages delivered before the session can only have come from the catch-up batch.
      for (const id of expectedIds.slice(0, DELIVERED))
        expect(firstListener.get(id), `first raw of ${id}`).toBe('old_messages');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.send({ type: 'stop', ...scope });
        const stopped = await Promise.race([
          exited.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), STOP_MS).unref()),
        ]);
        if (!stopped) child.kill('SIGKILL');
        await exited;
      }
    }
  },
  STAGE_MS * 3,
);
