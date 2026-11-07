// S2-21a: session statuses from the real gateway child reach the database (CLAUDE.md invariants 4,
// 5, 10). The production session child (session/child.ts runChild) runs under the gateway's
// development loader with the scripted zca SDK of apps/zalo-gateway/src/testing/scripted-zca.ts
// (never Zalo), as in gateway-no-loss.serial.test.ts; this test is its supervisor. The core
// (CoreStreamConsumer + createIngestProcessor with the status handler) reads the account stream.
// Then: channel_accounts goes to `connected` (last_probe_at set by the catch-up answer), with
// channel_account_status_events rows and `channel_account.status_changed` outbox rows, and to
// `disconnected` (reason `stopped`) once the child is stopped; every status the child reported over
// IPC was also on the stream. Serial: it forks a process. Test-owned keys only, deleted afterwards.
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

const WAIT_MS = 60_000;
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

it(
  'puts every gateway session status into channel_accounts, its history and the outbox',
  async () => {
    const f = await h.fixture();
    const account = f.channelAccountId;
    const streamKey = zaloEventsStreamKey(account);
    type Row = { session_state: string; status_reason: string | null; last_probe_at: Date | null };
    const accountRow = () =>
      withTenant(f.tenantId, async (tx) => {
        const r = await tx.execute<Row>(sql`SELECT session_state, status_reason, last_probe_at
          FROM channel_accounts WHERE id = ${account}`);
        return r.rows[0]!;
      });
    cleanups.push(async () => {
      await h.redis.del(
        streamKey,
        `${streamKey}:attempts:${zaloGatewayGroup(account)}`,
        zaloCoreAttemptsKey(account),
        zaloPinnedKey(account),
      );
      await h.redis.srem(ZALO_STREAM_INDEX, account);
    });
    // Nothing but the child writes statuses here (the fixture's FakeChannel has no listener yet).
    expect(await h.redis.xlen(streamKey)).toBe(0);
    expect(await accountRow()).toMatchObject({ last_probe_at: null });
    const dir = mkdtempSync(join(tmpdir(), 'gateway-status-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const stateFile = join(dir, 'state.json');
    const seed = String(100_000_000_000 + Math.floor(Math.random() * 800_000_000_000));
    const state = { version: 1, seed, total: 3, intervalMs: 20, overlap: 0, selfUid: SELF_UID };
    writeFileSync(stateFile, JSON.stringify({ ...state, startAt: Date.now(), delivered: 0 }));

    const scope = { tenantId: f.tenantId, channelAccountId: account };
    const ipcStates: string[] = [];
    const child: ChildProcess = fork(CHILD, [f.tenantId, account], {
      cwd: GATEWAY,
      execArgv: LOADER,
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        LOG_LEVEL: 'warn',
        REDIS_HOST: connection.host,
        REDIS_PORT: String(connection.port),
        REDIS_DB: String(connection.db),
        ...(process.env.REDIS_PASSWORD ? { REDIS_PASSWORD: process.env.REDIS_PASSWORD } : {}),
        SCRIPTED_ZCA_STATE: stateFile,
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    // The supervisor's side: the start message, then the statuses the child reports.
    child.on('message', (m: { type?: string; status?: { state: string }; streamed?: boolean }) => {
      if (m.type === 'status' && m.status) ipcStates.push(`${m.status.state}:${m.streamed}`);
    });
    child.on('error', () => undefined);
    child.once('spawn', () =>
      child.send({
        type: 'start',
        ...scope,
        account: { ...scope, kind: 'zalo_personal', selfUid: SELF_UID },
        credentials: { imei: 'scripted-imei', userAgent: 'scripted/1', cookie: [] },
        quota: null,
      }),
    );

    const streamsRedis = new Redis(connection);
    cleanups.push(async () => streamsRedis.disconnect());
    const streams = createTestStreams(streamsRedis);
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
    await vi.waitFor(
      async () => expect(await h.redis.sismember(ZALO_STREAM_INDEX, account)).toBe(1),
      { timeout: WAIT_MS, interval: 50 },
    );
    await streams.register(account);
    consumer.start();

    const history = () =>
      withTenant(f.tenantId, async (tx) => {
        const r = await tx.execute<{ to_state: string }>(sql`SELECT to_state
          FROM channel_account_status_events WHERE channel_account_id = ${account} ORDER BY at, id`);
        return r.rows.map((row) => row.to_state);
      });
    const outbox = () =>
      withTenant(f.tenantId, async (tx) => {
        const r = await tx.execute<{ state: string }>(sql`SELECT payload->>'state' AS state
          FROM outbox_events WHERE event_type = 'channel_account.status_changed'
            AND payload->>'channelAccountId' = ${account} ORDER BY created_at, id`);
        return r.rows.map((row) => row.state);
      });

    await vi.waitFor(
      async () => {
        const row = await accountRow();
        expect(row.session_state).toBe('connected');
        expect(row.last_probe_at).not.toBeNull();
      },
      { timeout: WAIT_MS, interval: 100 },
    );
    expect(await history()).toContain('connected');
    expect(await outbox()).toContain('connected');

    child.send({ type: 'stop', ...scope });
    expect(await exited).toBe(0);
    await vi.waitFor(
      async () =>
        expect(await accountRow()).toMatchObject({
          session_state: 'disconnected',
          status_reason: 'stopped',
        }),
      { timeout: WAIT_MS, interval: 100 },
    );
    expect((await history()).at(-1)).toBe('disconnected');
    expect((await outbox()).at(-1)).toBe('disconnected');
    // Every status the child told its supervisor was taken by its stream writer too.
    expect(ipcStates.length).toBeGreaterThanOrEqual(3);
    expect(ipcStates.every((s) => s.endsWith(':true'))).toBe(true);
    expect(ipcStates.at(-1)).toBe('disconnected:true');
  },
  WAIT_MS * 3,
);
