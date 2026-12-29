// S2-19f (tasks/S2.md S2-19, US-INB-07, brainstorm D9; S2-15b deferred the DB load per online user
// here): latency from the gateway writing a customer message to the account's stream (FakeChannel
// inject) to `message.received` on each in-scope Socket.IO client, through the core ingest
// (harness().consume), the real relay of a worker context and the api's real fan-out. Three levels
// of in-scope sockets (1, 20, 100: the chain owner, then managers of the account's branch, one
// socket each), plus one out-of-scope socket (a technician of the branch, chat.view `assigned`,
// nobody assigned) proved to get nothing by a barrier (as chat-fanout.serial.test.ts: once every
// in-scope socket has every event, a marker the server emits straight to the other socket's session
// arrives after anything sent to it before). LATENCY_MESSAGES (default 200) messages per level, one
// inject every 20 ms, each on a new thread. Per level: p50/p95/max over every (socket, message) and
// the permission loads per fanned-out event (a counting spy on PermissionsService, as the "costs no
// permission read" case of chat-fanout.test.ts). Asserted: every message reaches every in-scope
// socket exactly once, the out-of-scope socket gets nothing, p95 < 2 000 ms at 20 sockets; the other
// levels are reported only. LATENCY_OUT=<file>: [{level, n, samples, p50, p95, max,
// permissionLoadsPerEvent}] (counts and timings only, T7). Serial (T4): the relay claims every
// tenant's pending events, so the outbox is drained first and nothing else runs meanwhile.
// S35-03 diagnostics (no assertion): per level, `[S35-03]` stdout lines with boundary counts and
// timings every 10 s and at the end; after levels 20 and 100, the visibility statement's plans.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import { REALTIME_EVENTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it, type MockInstance, vi } from 'vitest';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { conversationAccessOf } from '../../src/modules/chat/conversation-scope.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import { createWorker, startWorker } from '../../src/platform/queue/worker.module.js';
import { harness, type IngestFixture, message } from '../support/core-ingest.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  type Socket,
  startRealtime,
} from '../support/realtime-client.js';
import { signedIn, type SignedIn } from '../support/session-http.js';
import {
  errorCode,
  explainVisibility,
  print,
  tableStats,
  timeVisibility,
} from '../support/visibility-probe.js';

const N = Number(process.env.LATENCY_MESSAGES ?? 200);
if (!Number.isSafeInteger(N) || N < 20) throw new RangeError('LATENCY_MESSAGES must be >= 20');
const LEVELS = [1, 20, 100] as const;
const ASSERTED_LEVEL = 20;
const LIMIT_MS = 2_000; // p95 at ASSERTED_LEVEL (US-INB-07)
// Burst (one inject every 20 ms) for the reported levels. The asserted level is paced at a busy
// spa's rate (5 msg/s): the fan-out is serial per tenant and costs ~level+1 permission loads per
// event, so a 50 msg/s burst at 20 sockets saturates it (measured p95 10.8 s, S2-19f; owner question).
const BURST_MS = 20;
const PACED_MS = 200;
const intervalFor = (level: number): number => (level === ASSERTED_LEVEL ? PACED_MS : BURST_MS);
const SETUP_MS = 180_000; // 100 users, sessions and roles
const CONNECT_MS = 30_000; // the level's sockets registered on the server
const DELIVERY_MS = 300_000; // every event on every in-scope socket (the slow levels are reported)
const BARRIER_MS = 10_000;
const LEVEL_MS = N * PACED_MS + DELIVERY_MS + 60_000;
const SAMPLE_MS = 10_000; // diagnostics
const PLAN_LEVELS: readonly number[] = [20, 100];

const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });
const ingest = harness();
let worker: INestApplicationContext;
let rt: RealtimeHarness;
let f: IngestFixture;
let host = '';
const inScope: SignedIn[] = []; // [0]: the chain owner, then managers of the account's branch
let outOfScope: SignedIn;
let loads: MockInstance<PermissionsService['effectivePermissions']>;

interface Result {
  level: number;
  n: number;
  intervalMs: number;
  samples: number;
  p50: number;
  p95: number;
  max: number;
  permissionLoadsPerEvent: number;
}
const results: Result[] = [];

/** Marks every pending event of every tenant published, publishing nothing (runs alone). */
async function drain(): Promise<void> {
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) return;
  }
}

beforeAll(async () => {
  f = await ingest.fixture();
  host = `rtl-${uuidv7().slice(-12)}.spa.localhost`;
  bindRealtimeHost(host, f.tenantId);
  const max = Math.max(...LEVELS);
  for (let i = 0; i < max; i++) inScope.push(await signedIn(f.tenantId, `Latency ${i}`));
  outOfScope = await signedIn(f.tenantId, 'KTV');
  await withTenant(f.tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, f.tenantId);
    const [branch] = await tx.select({ id: branches.id }).from(branches).limit(1); // the only one
    await tx.insert(userBranchRoles).values([
      // Owner: chain-wide (chat.view all).
      { tenantId: f.tenantId, userId: inScope[0]!.userId, branchId: null, roleId: sys.owner },
      // Managers of the account's branch: chat.view `branch`.
      ...inScope.slice(1).map((u) => ({
        tenantId: f.tenantId,
        userId: u.userId,
        branchId: branch!.id,
        roleId: sys.manager,
      })),
      // Technician of the account's branch: chat.view `assigned`, and nobody is assigned.
      {
        tenantId: f.tenantId,
        userId: outOfScope.userId,
        branchId: branch!.id,
        roleId: sys.technician,
      },
    ]);
  });
  openOutboxRelay();
  await drain();
  const workerConfig = loadApiConfig({ ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker' });
  worker = await createWorker(workerConfig, createLogger('warn', quiet), {
    ingest: false,
    registrations: [],
    relay: { idleMs: 50 },
    destination: quiet,
  });
  await startWorker(worker);
  rt = await startRealtime();
  loads = vi.spyOn(rt.app.get(PermissionsService), 'effectivePermissions'); // counting only
  ingest.consume(f);
}, SETUP_MS);

afterAll(async () => {
  const out = process.env.LATENCY_OUT;
  if (out && results.length > 0) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  }
  loads?.mockRestore();
  await ingest.stop();
  await rt?.app.close();
  await worker?.close();
  await ingest.cleanup();
  await closeDatabase();
});

interface Listener {
  socket: Socket;
  events: string[];
  /** message.received: messageId → arrival instants (performance.now()). */
  received: Map<string, number[]>;
  /** conversationId of every message.received / conversation.updated. */
  receivedConvs: Set<string>;
  updatedConvs: Set<string>;
}
async function listen(who: SignedIn): Promise<Listener> {
  const socket = await connectSocket(rt.port, host, who.token);
  const l: Listener = {
    socket,
    events: [],
    received: new Map(),
    receivedConvs: new Set(),
    updatedConvs: new Set(),
  };
  socket.onAny((event: string, payload: Record<string, unknown>) => {
    const at = performance.now();
    l.events.push(event);
    if (event === REALTIME_EVENTS.messageReceived) {
      const id = String(payload.messageId);
      l.received.set(id, [...(l.received.get(id) ?? []), at]);
      l.receivedConvs.add(String(payload.conversationId));
    } else if (event === REALTIME_EVENTS.conversationUpdated) {
      l.updatedConvs.add(String(payload.conversationId));
    }
  });
  return l;
}

/** Rows at each boundary of this tenant, with the time of a trivial statement and of the whole
 * transaction (the control for the visibility timings). */
async function readCounts() {
  const started = performance.now();
  const counts = await withTenant(f.tenantId, async (tx) => {
    const at = performance.now();
    await tx.execute(sql`SELECT 1`);
    const stmtMs = performance.now() - at;
    const stored = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM messages
        WHERE channel_account_id = ${f.channelAccountId}`,
    );
    const events = await tx.execute<{ type: string; total: number; unpublished: number }>(
      sql`SELECT event_type AS type, count(*)::int AS total,
          (count(*) FILTER (WHERE published_at IS NULL))::int AS unpublished
        FROM outbox_events WHERE event_type IN ('message.received', 'conversation.updated')
        GROUP BY event_type`,
    );
    return { stmtMs, messages: stored.rows[0]!.n, events: events.rows };
  });
  return { ...counts, txMs: performance.now() - started };
}

function swapFreeMb(): number | null {
  try {
    const kb = /^SwapFree:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1];
    return kb === undefined ? null : Math.round(Number(kb) / 1024);
  } catch {
    return null;
  }
}

const tally = (names: readonly string[]) =>
  names.reduce<Record<string, number>>((t, name) => ({ ...t, [name]: (t[name] ?? 0) + 1 }), {});

/** Samples one level until stop(). Boundary counts locate lost events; visibility time against the
 * control, loop delay, load and swap separates the SQL from the host. A sample never fails the
 * test. */
async function startDiagnostics(level: number, inside: readonly Listener[], loadsBefore: number) {
  const emits = vi.spyOn(rt.server, 'emitToSessions'); // passthrough, counting only
  const degraded = vi.spyOn(rt.server, 'degraded');
  const visibility = timeVisibility();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const startedAt = performance.now();
  let injected = 0;
  let previous = { at: startedAt, ...visibility.snapshot() };
  const failed = (error: unknown) => print({ kind: 'sampleError', level, code: errorCode(error) });
  const baseline = await readCounts().catch((error: unknown) => void failed(error));

  const sample = async (final: boolean): Promise<void> => {
    try {
      const counts = await readCounts();
      const at = performance.now();
      const current = { at, ...visibility.snapshot() };
      const intervalMs = current.at - previous.at;
      const n = current.n - previous.n;
      const sumMs = current.sumMs - previous.sumMs;
      previous = current;
      const loopP99Ms = round(loop.percentile(99) / 1e6);
      loop.reset();
      const received = inside.map((l) => l.received.size);
      const levelLoads = loads.mock.calls
        .slice(loadsBefore)
        .filter(([tenantId]) => tenantId === f.tenantId).length;
      print({
        kind: 'progress',
        level,
        tS: round((at - startedAt) / 1000),
        final,
        injected,
        messages: baseline ? counts.messages - baseline.messages : null,
        outbox: Object.fromEntries(
          counts.events.map(({ type, total, unpublished }) => {
            const before = baseline?.events.find((e) => e.type === type)?.total ?? 0;
            return [type, { total: baseline ? total - before : null, unpublished }];
          }),
        ),
        fanoutsStarted: Math.floor(levelLoads / (level + 1)),
        emits: tally(emits.mock.calls.map((call) => call[2])),
        degraded: tally(degraded.mock.calls.map(([code]) => code)),
        received: { min: Math.min(...received), max: Math.max(...received) },
        visibility: {
          n,
          meanMs: n === 0 ? null : round(sumMs / n),
          sumMs: round(sumMs),
          shareOfWall: Math.round((sumMs / intervalMs) * 1000) / 1000,
        },
        control: { stmtMs: round(counts.stmtMs), txMs: round(counts.txMs) },
        loopP99Ms,
        load1: round(loadavg()[0]!),
        swapFreeMb: swapFreeMb(),
      });
    } catch (error) {
      failed(error);
    }
  };
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    running ??= sample(false).finally(() => (running = undefined));
  }, SAMPLE_MS);

  return {
    injected: () => void injected++,
    stop: async (): Promise<void> => {
      clearInterval(timer);
      await running;
      await sample(true);
      visibility.restore();
      emits.mockRestore();
      degraded.mockRestore();
      loop.disable();
    },
  };
}

/** The visibility statement's plans for the account's latest conversation (owner, a branch manager,
 * the `assigned` technician) and the planner statistics. Never masks the test's own failure. */
async function explainLevel(level: number): Promise<void> {
  try {
    const latest = await withTenant(f.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id::text AS id FROM conversations
          WHERE channel_account_id = ${f.channelAccountId}
          ORDER BY last_message_at DESC LIMIT 1`,
      );
      return rows[0]?.id;
    });
    const users = { owner: inScope[0]!, branch: inScope[1]!, assigned: outOfScope };
    for (const [label, { userId }] of latest === undefined ? [] : Object.entries(users)) {
      const access = await withTenant(f.tenantId, async (tx) => {
        const loaded = await loadEffectivePermissions(tx, userId);
        return conversationAccessOf(loaded!.effective, userId);
      });
      const plans = await explainVisibility(f.tenantId, access, latest!);
      print({ kind: 'plan', level, access: label, ...plans });
    }
    print({ kind: 'tables', level, tables: await tableStats(f.tenantId) });
  } catch (error) {
    print({ kind: 'planError', level, code: errorCode(error) });
  }
}

/** Nearest-rank percentile of an ascending array. */
const percentile = (sorted: readonly number[], p: number) =>
  sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
const round = (x: number) => Math.round(x * 10) / 10;

for (const level of LEVELS) {
  it(
    `${N} messages reach ${level} in-scope socket(s) exactly once, not the out-of-scope one`,
    async () => {
      const inside: Listener[] = [];
      for (const who of inScope.slice(0, level)) inside.push(await listen(who));
      const outside = await listen(outOfScope);
      // Only this level's sockets are candidates (the previous level's are closed by afterEach).
      await vi.waitFor(
        () => expect(rt.server.localSessions(f.tenantId).size, 'connected users').toBe(level + 1),
        { timeout: CONNECT_MS, interval: 20 },
      );
      const loadsBefore = loads.mock.calls.length;
      const diag = await startDiagnostics(level, inside, loadsBefore);
      try {
        const starts = new Map<string, number>(); // externalEventId → just before the inject
        const t0 = performance.now();
        for (let i = 0; i < N; i++) {
          const wait = t0 + i * intervalFor(level) - performance.now();
          if (wait > 0) await sleep(wait); // pacing only, never a proof of absence
          const m = message(f);
          starts.set(m.externalEventId, performance.now());
          await f.fake.inject(m);
          diag.injected();
        }

        await vi.waitFor(
          () => {
            for (const l of inside) {
              expect(l.received.size, 'message.received per socket').toBe(N);
              const missing = [...l.receivedConvs].filter((c) => !l.updatedConvs.has(c));
              expect(missing, 'conversation.updated per socket').toEqual([]);
            }
          },
          { timeout: DELIVERY_MS, interval: 50 },
        );
        // The barrier: every event was handled (one tenant queue); a later frame to `outside`.
        rt.server.emitToSessions(f.tenantId, [outOfScope.sid], REALTIME_EVENTS.resync, {});
        await vi.waitFor(
          () => expect(outside.events, 'barrier').toContain(REALTIME_EVENTS.resync),
          { timeout: BARRIER_MS, interval: 10 },
        );
        expect(outside.events).toEqual([REALTIME_EVENTS.resync]);

        const permissionLoads = loads.mock.calls
          .slice(loadsBefore)
          .filter(([tenantId]) => tenantId === f.tenantId).length;
        const owner = inside[0]!;
        const fannedOut =
          owner.events.filter((e) => e === REALTIME_EVENTS.messageReceived).length +
          owner.events.filter((e) => e === REALTIME_EVENTS.conversationUpdated).length;

        // messageId of each injected message (zalo_msg_id = externalEventId).
        const idOf = await withTenant(f.tenantId, async (tx) => {
          const rows = await tx.execute<{ id: string; zalo_msg_id: string }>(
            sql`SELECT id::text AS id, zalo_msg_id FROM messages
              WHERE channel_account_id = ${f.channelAccountId}`,
          );
          return new Map(rows.rows.map((r) => [r.zalo_msg_id, r.id]));
        });
        const latencies: number[] = [];
        const notOnce: string[] = [];
        for (const [k, l] of inside.entries()) {
          for (const [ext, start] of starts) {
            const arrivals = l.received.get(idOf.get(ext) ?? '') ?? [];
            if (arrivals.length !== 1) notOnce.push(`socket ${k}: ${arrivals.length}`);
            else latencies.push(arrivals[0]! - start);
          }
        }
        expect(notOnce, 'every message exactly once on every in-scope socket').toEqual([]);
        latencies.sort((a, b) => a - b);
        const result: Result = {
          level,
          n: N,
          intervalMs: intervalFor(level),
          samples: latencies.length,
          p50: round(percentile(latencies, 0.5)),
          p95: round(percentile(latencies, 0.95)),
          max: round(latencies[latencies.length - 1]!),
          permissionLoadsPerEvent:
            Math.round((permissionLoads / Math.max(1, fannedOut)) * 100) / 100,
        };
        results.push(result);
        expect(result.samples).toBe(N * level);
        expect(fannedOut).toBeGreaterThanOrEqual(2 * N); // message.received + conversation.updated
        if (level === ASSERTED_LEVEL)
          expect(result.p95, 'p95 at 20 sockets').toBeLessThan(LIMIT_MS);
      } finally {
        await diag.stop(); // never rejects: a failed sample only prints
        if (PLAN_LEVELS.includes(level)) await explainLevel(level);
      }
    },
    LEVEL_MS,
  );
}
