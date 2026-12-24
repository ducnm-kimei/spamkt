// S3-06c end to end (US-INB-09, US-INB-10; permissions.md §7.1, §8; invariants 1, 2, 4): an
// assignee change over HTTP (manager removal, first reply into the queue) writes its outbox event,
// the real relay of a worker context publishes it, and the api's fan-out tells each socket what the
// API now lets it see: conversation.assignees_changed to who reads the thread, access_revoked to
// who lost it. After a removal, the next customer message (core ingest, FakeChannel, no Zalo)
// reaches the remaining assignee and the manager once, never the removed Sale. A serial file: the
// relay claims every tenant's pending events, so the outbox is drained first.
import { Writable } from 'node:stream';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import { REALTIME_EVENTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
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
  pause,
  type RealtimeHarness,
  type Socket,
  startRealtime,
} from '../support/realtime-client.js';
import { signedIn, type SignedIn } from '../support/session-http.js';

const CHANGED = 'conversation.assignees_changed';
const REVOKED = 'conversation.access_revoked';
const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });
const ingest = harness();
let worker: INestApplicationContext;
let rt: RealtimeHarness;
let f: IngestFixture;
let host = '';
let manager: SignedIn;
let saleB1: SignedIn;
let saleB2: SignedIn;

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
  host = `rta-${uuidv7().slice(-12)}.spa.localhost`;
  bindRealtimeHost(host, f.tenantId);
  manager = await signedIn(f.tenantId, 'Quan ly B');
  saleB1 = await signedIn(f.tenantId, 'Sale B1');
  saleB2 = await signedIn(f.tenantId, 'Sale B2');
  await withTenant(f.tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, f.tenantId);
    const [branch] = await tx.select({ id: branches.id }).from(branches).limit(1); // the only one
    for (const [who, roleId] of [
      [manager, sys.manager],
      [saleB1, sys.sale],
      [saleB2, sys.sale],
    ] as const) {
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: f.tenantId, userId: who.userId, branchId: branch!.id, roleId });
    }
    // Staff may only send from a connected account.
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${f.channelAccountId}`,
    );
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
  ingest.consume(f);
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
const count = (got: Got[], event: string, conversationId: string) =>
  got.filter((g) => g.event === event && g.payload.conversationId === conversationId).length;
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error('not yet');
    },
    { timeout: ms, interval: 5 },
  );
}
const call = (method: string, path: string, who: SignedIn, body?: unknown) =>
  send(rt.port, method, `${host}:${rt.port}`, path, {
    lines: [['authorization', `Bearer ${who.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** A customer message through the core ingest; the id of its (new or existing) conversation. */
async function inbound(threadId: string): Promise<string> {
  await f.fake.inject(message(f, { threadId, senderUid: threadId }));
  let id: string | undefined;
  await vi.waitFor(async () => {
    id = await withTenant(f.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM conversations WHERE thread_id = ${threadId}`,
      );
      return rows[0]?.id;
    });
    expect(id).toBeDefined();
  });
  return id!;
}

it('a removed Sale gets access_revoked, then never the next message; the others get it once', async () => {
  const threadId = `uid-${uuidv7()}`;
  const conv = await inbound(threadId);
  const base = `/conversations/${conv}/assignees`;
  const [b1, b2, mgr] = [await listen(saleB1), await listen(saleB2), await listen(manager)];
  for (const who of [saleB1, saleB2]) {
    const reply = await call('POST', base, manager, { userId: who.userId, kind: 'sale' });
    expect(reply.status).toBe(201);
  }
  // Both assignments are relayed (one tenant's events in order) before the removal is counted.
  await until(() => count(mgr.got, CHANGED, conv) === 2 && count(b2.got, CHANGED, conv) === 2);
  for (const x of [b1, b2, mgr]) x.got.length = 0;
  expect((await call('DELETE', `${base}/${saleB1.userId}`, manager)).status).toBe(204);
  await until(() => count(b1.got, REVOKED, conv) === 1);
  await until(() => count(b2.got, CHANGED, conv) === 1 && count(mgr.got, CHANGED, conv) === 1);
  expect(count(b1.got, CHANGED, conv)).toBe(0);
  expect(count(b2.got, REVOKED, conv) + count(mgr.got, REVOKED, conv)).toBe(0);
  expect((await call('GET', `/conversations/${conv}`, saleB1)).status).toBe(404);

  await inbound(threadId);
  const received = REALTIME_EVENTS.messageReceived;
  await until(() => count(b2.got, received, conv) === 1 && count(mgr.got, received, conv) === 1);
  await pause(3_000);
  expect(count(b1.got, received, conv)).toBe(0);
  expect(count(b2.got, received, conv)).toBe(1);
  expect(count(mgr.got, received, conv)).toBe(1);
});

it('the first reply into the queue revokes it for the other Sale; removing the last Sale gives it back', async () => {
  const conv = await inbound(`uid-${uuidv7()}`);
  const [b1, b2, mgr] = [await listen(saleB1), await listen(saleB2), await listen(manager)];
  const reply = await call('POST', `/conversations/${conv}/messages`, saleB1, {
    externalMessageId: uuidv7(),
    text: 'Da em chao chi',
  });
  expect(reply.status).toBe(202);
  await until(() => count(b2.got, REVOKED, conv) === 1);
  await until(() => count(mgr.got, CHANGED, conv) === 1 && count(b1.got, CHANGED, conv) === 1);
  expect(count(b2.got, CHANGED, conv)).toBe(0);
  expect((await call('GET', `/conversations/${conv}`, saleB2)).status).toBe(404);

  const removed = await call(
    'DELETE',
    `/conversations/${conv}/assignees/${saleB1.userId}`,
    manager,
  );
  expect(removed.status).toBe(204);
  await until(() => count(b2.got, CHANGED, conv) === 1);
  await until(() => count(mgr.got, CHANGED, conv) === 2 && count(b1.got, CHANGED, conv) === 2);
  expect(count(b2.got, REVOKED, conv)).toBe(1);
  expect(count(b1.got, REVOKED, conv)).toBe(0); // back in the queue of its branch
  expect((await call('GET', `/conversations/${conv}`, saleB2)).status).toBe(200);
});
