// S3-07c end to end (US-INB-11, US-INB-12; permissions.md §7.1 item 2g, §8; invariants 1, 2, 7):
// a note with a mention over HTTP writes note.created and notifications.changed to the outbox, the
// real relay of a worker context publishes them, and the api's fan-out tells the manager who reads
// the thread (note.created { conversationId, noteId }) and rings the mentioned manager's bell
// (notifications.changed {}); a technician of another branch gets nothing. Deleting the note and
// marking notifications read reach the same sockets. The conversation comes from the core ingest
// (FakeChannel, no Zalo). A serial file: the relay claims every tenant's pending events.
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
import { json, signedIn, type SignedIn } from '../support/session-http.js';

const CREATED = REALTIME_EVENTS.noteCreated;
const DELETED = REALTIME_EVENTS.noteDeleted;
const BELL = REALTIME_EVENTS.notificationsChanged;
const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });
const ingest = harness();
let worker: INestApplicationContext;
let rt: RealtimeHarness;
let f: IngestFixture;
let host = '';
let manager: SignedIn;
let saleB1: SignedIn;
let techC: SignedIn;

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
  host = `rtn-${uuidv7().slice(-12)}.spa.localhost`;
  bindRealtimeHost(host, f.tenantId);
  manager = await signedIn(f.tenantId, 'Quan ly B');
  saleB1 = await signedIn(f.tenantId, 'Sale B1');
  techC = await signedIn(f.tenantId, 'KTV C');
  await withTenant(f.tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, f.tenantId);
    const [branch] = await tx.select({ id: branches.id }).from(branches).limit(1); // the only one
    const branchC = uuidv7();
    await tx.insert(branches).values({ id: branchC, tenantId: f.tenantId, name: 'Co so C' });
    for (const [who, roleId, branchId] of [
      [manager, sys.manager, branch!.id],
      [saleB1, sys.sale, branch!.id],
      [techC, sys.technician, branchC],
    ] as const) {
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: f.tenantId, userId: who.userId, branchId, roleId });
    }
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
const count = (got: Got[], event: string) => got.filter((g) => g.event === event).length;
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
/** A customer message through the core ingest; the id of its new conversation (the queue). */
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

it('a note mentioning the manager: note.created and one bell for them, nothing for KTV C', async () => {
  const conv = await inbound(`uid-${uuidv7()}`);
  const [mgr, tech, sale] = [await listen(manager), await listen(techC), await listen(saleB1)];
  const created = await call('POST', `/conversations/${conv}/notes`, saleB1, {
    body: 'Chi hen thu 7',
    mentionUserIds: [manager.userId],
  });
  expect(created.status).toBe(201);
  const noteId = String(json(created.text).id);
  await until(() => count(mgr.got, CREATED) === 1 && count(mgr.got, BELL) === 1);
  await until(() => count(sale.got, CREATED) === 1); // the author's own other tabs reload too
  await pause(3_000);
  expect(mgr.got.filter((g) => g.event === CREATED)).toEqual([
    { event: CREATED, payload: { conversationId: conv, noteId } },
  ]);
  expect(mgr.got.filter((g) => g.event === BELL)).toEqual([{ event: BELL, payload: {} }]);
  expect(count(sale.got, BELL)).toBe(0); // the author is never notified
  expect(tech.got).toEqual([]);

  for (const x of [mgr, tech, sale]) x.got.length = 0;
  const removed = await call('DELETE', `/conversations/${conv}/notes/${noteId}`, saleB1);
  expect(removed.status).toBe(204);
  await until(() => count(mgr.got, DELETED) === 1 && count(sale.got, DELETED) === 1);
  expect(mgr.got).toEqual([{ event: DELETED, payload: { conversationId: conv, noteId } }]);

  for (const x of [mgr, tech, sale]) x.got.length = 0;
  const read = await call('POST', '/notifications/read', manager, { all: true });
  expect(read.status).toBe(200);
  expect(json(read.text)).toEqual({ unreadCount: 0 });
  await until(() => count(mgr.got, BELL) === 1);
  await pause(1_000);
  expect(mgr.got).toEqual([{ event: BELL, payload: {} }]);
  expect(count(sale.got, BELL) + count(tech.got, BELL)).toBe(0);
  expect(tech.got).toEqual([]);
});
