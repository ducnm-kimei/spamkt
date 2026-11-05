// End to end (S2-15b; US-INB-07: a customer's message on the dashboard in < 2 s): an inbound
// customer message through the core ingest (FakeChannel and test streams, no Zalo) writes its
// outbox events, the real relay of a worker context publishes them, and the api's fan-out delivers
// message.received and conversation.updated to an in-scope socket within 2 000 ms of the ingest;
// an out-of-scope socket of the same tenant gets nothing (barrier: once the in-scope socket has
// both events, a marker the server emits straight to the other socket's session arrives after
// anything sent to it before). A serial file: the relay claims every tenant's pending events, so
// the outbox is drained first and nothing else runs meanwhile.
import { Writable } from 'node:stream';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import { REALTIME_EVENTS } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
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
import { send } from '../support/http.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  type Socket,
  startRealtime,
} from '../support/realtime-client.js';
import { signedIn, type SignedIn } from '../support/session-http.js';

const LIMIT_MS = 2_000;
const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });
const ingest = harness();
let worker: INestApplicationContext;
let rt: RealtimeHarness;
let f: IngestFixture;
let host = '';
let inScope: SignedIn;
let outOfScope: SignedIn;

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
  host = `rtf-${uuidv7().slice(-12)}.spa.localhost`;
  bindRealtimeHost(host, f.tenantId);
  inScope = await signedIn(f.tenantId, 'Chu so huu');
  outOfScope = await signedIn(f.tenantId, 'KTV');
  await withTenant(f.tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, f.tenantId);
    const branchId = null; // owner: chain-wide (chat.view all)
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: f.tenantId, userId: inScope.userId, branchId, roleId: sys.owner });
    const [branch] = await tx.select({ id: branches.id }).from(branches).limit(1); // the only one
    // Technician of the account's branch: chat.view `assigned`, and nobody is assigned.
    await tx.insert(userBranchRoles).values({
      tenantId: f.tenantId,
      userId: outOfScope.userId,
      branchId: branch!.id,
      roleId: sys.technician,
    });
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
});
afterAll(async () => {
  await ingest.stop();
  await rt?.app.close();
  await worker?.close();
  await ingest.cleanup();
  await closeDatabase();
});

type Got = { event: string; payload: Record<string, unknown> };
async function listen(who: SignedIn): Promise<{ socket: Socket; got: Got[] }> {
  const socket = await connectSocket(rt.port, host, who.token);
  const got: Got[] = [];
  socket.onAny((event: string, payload: Record<string, unknown>) => got.push({ event, payload }));
  return { socket, got };
}
const has = (got: Got[], event: string) => got.some((g) => g.event === event);

it('an ingested customer message reaches the in-scope socket in < 2 s, not the other', async () => {
  const inside = await listen(inScope);
  const outside = await listen(outOfScope);
  ingest.consume(f);
  const start = performance.now();
  await f.fake.inject(message(f));
  await vi.waitFor(
    () => {
      expect(has(inside.got, REALTIME_EVENTS.messageReceived)).toBe(true);
      expect(has(inside.got, REALTIME_EVENTS.conversationUpdated)).toBe(true);
    },
    { timeout: LIMIT_MS, interval: 5 },
  );
  expect(performance.now() - start).toBeLessThanOrEqual(LIMIT_MS);
  const conversationId = inside.got.find((g) => g.event === REALTIME_EVENTS.messageReceived)!
    .payload.conversationId as string;
  // The barrier: both events were handled (one tenant queue); a later frame to `outside`.
  rt.server.emitToSessions(f.tenantId, [outOfScope.sid], REALTIME_EVENTS.resync, {});
  await vi.waitFor(() => expect(has(outside.got, REALTIME_EVENTS.resync)).toBe(true));
  expect(outside.got.map((g) => g.event)).toEqual([REALTIME_EVENTS.resync]);
  // Exactly what the API says to each of them.
  const detail = (who: SignedIn) =>
    send(rt.port, 'GET', `${host}:${rt.port}`, `/conversations/${conversationId}`, {
      lines: [['authorization', `Bearer ${who.token}`]],
    });
  expect((await detail(inScope)).status).toBe(200);
  expect((await detail(outOfScope)).status).toBe(404);
});
