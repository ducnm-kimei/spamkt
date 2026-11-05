// Revocation cuts the socket (S2-15a; US-INB-07: "disconnected at once when its session is
// revoked"; erd.md user_sessions; invariants 1, 2): every real revocation path over HTTP, through
// the real outbox relay (a worker context, as worker-relay.serial.test.ts builds it) and pub/sub,
// cuts the revoked session's socket within 2 000 ms of the HTTP reply, and nothing else. Also: a
// tenant suspension, the handshake race (revoked before the socket registers) and the periodic
// sweep for a revocation that wrote no event. A serial file: the relay claims every tenant's
// pending events, so the outbox is drained first and nothing else runs meanwhile.
import { Writable } from 'node:stream';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, userBranchRoles, userCredentials, users } from '../../src/db/schema/index.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  openOutboxRelay,
  relayBatch,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { createWorker, startWorker } from '../../src/platform/queue/worker.module.js';
import { send } from '../support/http.js';
import { revokeAllSessions } from '../support/permission-world.js';
import { createProvisionedTenant } from '../support/provisioned-tenant-fixture.js';
import {
  bindRealtimeHost,
  connectSocket,
  pause,
  type RealtimeHarness,
  type Socket,
  startRealtime,
  waitDisconnect,
} from '../support/realtime-client.js';
import { call, openSession, signedIn, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const LIMIT_MS = 2_000;
const A = 'rtr-a.spa.localhost';
const B = 'rtr-b.spa.localhost';
const OLD = 'Mật khẩu cũ 12345';
const NEW = 'Mật khẩu mới 67890';
const quiet = new Writable({ write: (_chunk, _encoding, done) => done() });

let worker: INestApplicationContext;
let h: RealtimeHarness;
let tenantA = '';
let tenantB = '';
let manager: SignedIn;
let branchId = '';
let sale = '';
let hash = '';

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
  hash = await new PasswordService().hash(OLD);
  tenantA = await createTestTenant('Spa realtime revocation A');
  tenantB = await createTestTenant('Spa realtime revocation B');
  bindRealtimeHost(A, tenantA);
  bindRealtimeHost(B, tenantB);
  manager = await signedIn(tenantA, 'Quản lý');
  branchId = uuidv7();
  await withTenant(tenantA, async (tx) => {
    const sys = await seedSystemRoles(tx, tenantA);
    sale = sys.sale;
    await tx.insert(branches).values({ id: branchId, tenantId: tenantA, name: 'CS1' });
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantA, userId: manager.userId, branchId, roleId: sys.manager });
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
  h = await startRealtime();
});
afterAll(async () => {
  await h?.app.close();
  await worker?.close();
  await closeDatabase();
});

const connect = (who: SignedIn, host = A, harness = h) =>
  connectSocket(harness.port, host, who.token);
/** Within LIMIT_MS of now (call it right after the HTTP reply). */
const cutInTime = async (socket: Socket) =>
  expect(await waitDisconnect(socket, LIMIT_MS)).toBeLessThanOrEqual(LIMIT_MS);
const stays = async (...sockets: Socket[]) => {
  await pause(300);
  for (const socket of sockets) expect(socket.connected).toBe(true);
};
/** A Sale of the manager's branch with two sessions. */
async function staff(name: string) {
  const who = await signedIn(tenantA, name);
  await withTenant(tenantA, (tx) =>
    tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantA, userId: who.userId, branchId, roleId: sale }),
  );
  return { who, second: await openSession(tenantA, who.userId) };
}
/** An active user with a password (the login and password-change paths). */
async function account() {
  const userId = uuidv7();
  const email = `${userId}@spa.vn`;
  await withTenant(tenantA, async (tx) => {
    await tx
      .insert(users)
      .values({ id: userId, tenantId: tenantA, fullName: 'Lan', email, status: 'active' });
    await tx.insert(userCredentials).values({ tenantId: tenantA, userId, passwordHash: hash });
  });
  return { userId, email };
}
const post = (path: string, body: unknown, lines: [string, string][] = []) =>
  send(h.port, 'POST', `${A}:${h.port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    lines,
  });
const bearer = (token: string): [string, string][] => [['authorization', `Bearer ${token}`]];
/** A real login: its access token and spa_refresh cookie value. */
async function login(email: string) {
  const reply = await post('/auth/login', { identifier: email, password: OLD });
  expect(reply.status).toBe(200);
  const line = (reply.headers['set-cookie'] ?? []).find((l) => l.startsWith('spa_refresh='))!;
  const cookie = decodeURIComponent(line.split(';')[0]!.slice('spa_refresh='.length));
  const { accessToken } = JSON.parse(reply.text) as { accessToken: string };
  return { accessToken, cookie };
}
const refresh = (cookie: string) =>
  post('/auth/refresh', undefined, [['cookie', `spa_refresh=${cookie}`]]);

describe('every revocation path cuts the socket of the revoked session', () => {
  it('DELETE /api/me/sessions/:id', async () => {
    const me = await signedIn(tenantA, 'Lan');
    const other = await openSession(tenantA, me.userId);
    const [current, revoked] = [await connect(me), await connect(other)];
    const reply = await call(h, 'DELETE', A, `/me/sessions/${other.sid}`, me.token);
    expect(reply.status).toBe(204);
    await cutInTime(revoked);
    await stays(current);
  });

  it('DELETE /api/me/sessions: the other sessions; the current one stays connected', async () => {
    const me = await signedIn(tenantA, 'Lan');
    const second = await openSession(tenantA, me.userId);
    const third = await openSession(tenantA, me.userId);
    const current = await connect(me);
    const cut = [await connect(second), await connect(third)];
    const neighbour = await connect(await signedIn(tenantA, 'Mai'));
    expect((await call(h, 'DELETE', A, '/me/sessions', me.token)).status).toBe(204);
    for (const socket of cut) await cutInTime(socket);
    await stays(current, neighbour);
  });

  it('DELETE /api/users/:id/sessions/:sid: a manager revokes a staff session', async () => {
    const { who, second } = await staff('Hoa');
    const [revoked, kept] = [await connect(who), await connect(second)];
    const path = `/users/${who.userId}/sessions/${who.sid}`;
    expect((await call(h, 'DELETE', A, path, manager.token)).status).toBe(204);
    await cutInTime(revoked);
    await stays(kept);
  });

  it('POST /api/users/:id/disable: every session of that user', async () => {
    const { who, second } = await staff('Đào');
    const cut = [await connect(who), await connect(second)];
    const bystander = await connect(manager);
    const reply = await call(h, 'POST', A, `/users/${who.userId}/disable`, manager.token);
    expect(reply.status).toBe(204);
    for (const socket of cut) await cutInTime(socket);
    await stays(bystander);
  });

  it('POST /api/me/password: the other sessions; the current one stays connected', async () => {
    const { userId } = await account();
    const cur = await openSession(tenantA, userId);
    const other = await openSession(tenantA, userId);
    const [current, revoked] = [await connect(cur), await connect(other)];
    const body = { currentPassword: OLD, newPassword: NEW };
    expect((await post('/me/password', body, bearer(cur.token))).status).toBe(204);
    await cutInTime(revoked);
    await stays(current);
  });

  it('POST /api/auth/logout', async () => {
    const me = await signedIn(tenantA, 'Lan');
    const other = await openSession(tenantA, me.userId);
    const [out, kept] = [await connect(me), await connect(other)];
    expect((await post('/auth/logout', undefined, bearer(me.token))).status).toBe(204);
    await cutInTime(out);
    await stays(kept);
  });

  it('POST /api/auth/refresh with a used refresh token (reuse)', async () => {
    const { email } = await account();
    const { accessToken, cookie } = await login(email);
    const socket = await connectSocket(h.port, A, accessToken);
    const bystander = await connect(manager);
    expect((await refresh(cookie)).status).toBe(200); // rotates
    expect((await refresh(cookie)).status).toBe(401); // reuse: the session is revoked
    await cutInTime(socket);
    await stays(bystander);
  });
});

describe('tenant suspension, handshake race and sweep', () => {
  it("suspending a tenant cuts all of its sockets and none of another tenant's", async () => {
    const t = await createProvisionedTenant();
    const host = `rtr-${t.tenantId.slice(-12)}.spa.localhost`;
    bindRealtimeHost(host, t.tenantId);
    const cut = [
      await connect(await signedIn(t.tenantId, 'Lan'), host),
      await connect(await signedIn(t.tenantId, 'Mai'), host),
    ];
    const other = await connect(await signedIn(tenantB, 'Hoa'), B);
    const { tenantId, adminId } = t;
    await withPlatformTenant(tenantId, (tx) =>
      tx.execute(
        sql`SELECT public.platform_suspend_tenant(${tenantId}::uuid, ${adminId}::uuid, NULL, NULL)`,
      ),
    );
    for (const socket of cut) await cutInTime(socket);
    await stays(other);
  });

  it('a session revoked before its socket registers is cut right after connecting', async () => {
    const me = await signedIn(tenantA, 'Lan');
    h.server.disconnectSessions(tenantA, [me.sid]); // the event won the race with the handshake
    const socket = await connect(me);
    expect(await waitDisconnect(socket, 1_000)).toBeLessThan(1_000);
  });

  it('the sweep cuts a session revoked without any event', async () => {
    const swept = await startRealtime({ realtime: { sweepMs: 200 } });
    try {
      const me = await signedIn(tenantA, 'Lan');
      const socket = await connect(me, A, swept);
      const neighbour = await connect(await signedIn(tenantA, 'Mai'), A, swept);
      await revokeAllSessions(tenantA, me.userId); // revokeUserSessions: no outbox row
      expect(await waitDisconnect(socket, 1_000)).toBeLessThan(1_000);
      await stays(neighbour);
    } finally {
      await swept.app.close();
    }
  });
});
