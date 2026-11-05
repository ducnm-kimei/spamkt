// Two API instances on one Valkey (S2-15a; brainstorm H1, D4; invariants 1, 2): the Redis adapter
// sees and cuts a socket of the other instance (cluster-wide operations), and the revocation
// events, PUBLISHed straight on `t:<tenant>:<type>` in the relay's message shape, cut the named
// sessions on BOTH instances and nothing else: not another session of the same user, not another
// tenant, not a message naming another tenant than its channel. Tenants, users and event ids are
// fresh UUID v7 (no relay involved: not a serial suite).
import { PLATFORM_TENANT_EVENTS, SESSIONS_REVOKED_EVENT, TENANT_SUSPENDED } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditEventType } from '../../src/modules/audit/audit-writer.js';
import { sessionRoom } from '../../src/modules/realtime/realtime.server.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { revokeUserSessions } from '../../src/modules/auth/sessions.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import {
  bindRealtimeHost,
  connectSocket,
  pause,
  type RealtimeHarness,
  type Socket,
  startRealtime,
  waitDisconnect,
} from '../support/realtime-client.js';
import { config, openSession, signedIn, type SignedIn } from '../support/session-http.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const redis = new Redis(redisOptions(config.redis));
let one: RealtimeHarness;
let two: RealtimeHarness;
let tenantA = '';
let tenantB = '';
const A = 'rtc-a.spa.localhost';
const B = 'rtc-b.spa.localhost';

beforeAll(async () => {
  tenantA = await createTestTenant('Spa realtime cluster A');
  tenantB = await createTestTenant('Spa realtime cluster B');
  bindRealtimeHost(A, tenantA);
  bindRealtimeHost(B, tenantB);
  one = await startRealtime();
  two = await startRealtime();
});
afterAll(async () => {
  await one?.app.close();
  await two?.app.close();
  redis.disconnect();
  await closeDatabase();
});

const on = (h: RealtimeHarness, host: string, who: SignedIn) =>
  connectSocket(h.port, host, who.token);
/** Publishes like relay.ts: `{eventId, tenantId, type, version, data}` on `t:<tenant>:<type>`. */
const publish = (channel: string, type: string, data: unknown, envelope = channel) =>
  redis.publish(
    eventChannel(channel, type),
    JSON.stringify({ eventId: uuidv7(), tenantId: envelope, type, version: 1, data }),
  );
const stays = async (...sockets: Socket[]) => {
  await pause(400);
  for (const socket of sockets) expect(socket.connected).toBe(true);
};
const revokedEvent = (who: SignedIn, mode: string, sessionIds: string[], kept: string | null) => ({
  userId: who.userId,
  reason: 'self',
  mode,
  keptSessionId: kept,
  sessionIds,
  sessionCount: Math.max(1, sessionIds.length),
});

describe('Redis adapter across two instances', () => {
  it('fetchSockets and disconnectSockets of instance 1 reach a socket of instance 2', async () => {
    const lan = await signedIn(tenantA, 'Lan');
    await on(one, A, lan); // instance 1 has opened its adapter
    const remote = await on(two, A, lan);
    const room = sessionRoom(tenantA, lan.sid);
    const seen = await one.server.io!.in(room).fetchSockets();
    expect(seen.map((s) => s.id)).toContain(remote.id);
    one.server.io!.in(room).disconnectSockets(true);
    expect(await waitDisconnect(remote, 2_000)).toBeLessThan(2_000);
  });
});

describe('revocation events on every instance', () => {
  it('user.sessions_revoked selected: that session on both instances, nothing else', async () => {
    const lan = await signedIn(tenantA, 'Lan');
    const other = await openSession(tenantA, lan.userId);
    const foreign = await signedIn(tenantB, 'Hoa');
    const [s1, s2] = [await on(one, A, lan), await on(two, A, lan)];
    const keep = [await on(one, A, other), await on(two, A, other), await on(two, B, foreign)];
    await publish(tenantA, SESSIONS_REVOKED_EVENT, revokedEvent(lan, 'selected', [lan.sid], null));
    await waitDisconnect(s1, 2_000);
    await waitDisconnect(s2, 2_000);
    await stays(...keep);
  });

  it('user.sessions_revoked all-except-current cuts its sessionIds; the kept one stays', async () => {
    const lan = await signedIn(tenantA, 'Lan');
    const second = await openSession(tenantA, lan.userId);
    const third = await openSession(tenantA, lan.userId);
    const kept = [await on(one, A, lan), await on(two, A, lan)];
    const cut = [await on(one, A, second), await on(two, A, third)];
    // Only the listed ids: beyond 100, each session's own audit.auth.session_revoked cuts it.
    const data = revokedEvent(lan, 'all-except-current', [second.sid, third.sid], lan.sid);
    await publish(tenantA, SESSIONS_REVOKED_EVENT, data);
    for (const socket of cut) await waitDisconnect(socket, 2_000);
    await stays(...kept);
  });

  it('audit.auth.session_revoked cuts its session on both instances', async () => {
    const lan = await signedIn(tenantA, 'Lan');
    const other = await openSession(tenantA, lan.userId);
    const cut = [await on(one, A, lan), await on(two, A, lan)];
    const keep = [await on(two, A, other)];
    await publish(tenantA, auditEventType('auth.session_revoked'), {
      action: 'auth.session_revoked',
      actor: { kind: 'user', id: lan.userId },
      object: { type: 'session', id: lan.sid },
      before: null,
      after: { userId: lan.userId, reason: 'self' },
    });
    for (const socket of cut) await waitDisconnect(socket, 2_000);
    await stays(...keep);
  });

  it('tenant.suspended cuts the sockets its database state voids, of that tenant only', async () => {
    const tenantS = await createTestTenant('Spa realtime cluster suspended');
    const S = `rtc-${tenantS.slice(-12)}.spa.localhost`;
    bindRealtimeHost(S, tenantS);
    const [x, y] = [await signedIn(tenantS, 'Lan'), await signedIn(tenantS, 'Mai')];
    const neighbour = await signedIn(tenantA, 'Hoa');
    const cut = [await on(one, S, x), await on(two, S, y)];
    const keep = [await on(one, A, neighbour), await on(two, A, neighbour)];
    const at = new Date().toISOString();
    const data = { tenantId: tenantS, status: 'suspended', sessionCutoffAt: at, changedAt: at };
    expect(PLATFORM_TENANT_EVENTS[TENANT_SUSPENDED][1].safeParse(data).success).toBe(true);
    await setTenantStatus(tenantS, 'suspended'); // what platform_suspend_tenant commits first
    await publish(tenantS, TENANT_SUSPENDED, data);
    for (const socket of cut) await waitDisconnect(socket, 2_000);
    await stays(...keep);
  });

  it('a late or replayed revocation never cuts the new session of a user who logged in again', async () => {
    const lan = await signedIn(tenantA, 'Lan');
    await withTenant(tenantA, (tx) => revokeUserSessions(tx, lan.userId, 'self')); // "everywhere"
    const again = await openSession(tenantA, lan.userId); // logged in again
    const live = [await on(one, A, again), await on(two, A, again)];
    const late = revokedEvent(lan, 'all', [lan.sid], null);
    await publish(tenantA, SESSIONS_REVOKED_EVENT, late);
    await publish(tenantA, SESSIONS_REVOKED_EVENT, late); // delivered twice
    await publish(tenantA, auditEventType('auth.session_revoked'), {
      action: 'auth.session_revoked',
      actor: { kind: 'user', id: lan.userId },
      object: { type: 'session', id: lan.sid },
      before: null,
      after: { userId: lan.userId, reason: 'self' },
    });
    await stays(...live);
    // Nor is the new session blocked: it reconnects at once on both instances.
    expect((await on(one, A, again)).connected).toBe(true);
    expect((await on(two, A, again)).connected).toBe(true);
  });

  it('a tenant.suspended replayed after reactivation cuts no session of the active tenant', async () => {
    const tenantR = await createTestTenant('Spa realtime cluster replay');
    const R = `rtc-${tenantR.slice(-12)}.spa.localhost`;
    bindRealtimeHost(R, tenantR);
    const at = new Date().toISOString();
    await setTenantStatus(tenantR, 'suspended');
    await setTenantStatus(tenantR, 'active'); // reactivated; sessions after the cutoff are live
    const fresh = await signedIn(tenantR, 'Lan');
    const live = [await on(one, R, fresh), await on(two, R, fresh)];
    const data = { tenantId: tenantR, status: 'suspended', sessionCutoffAt: at, changedAt: at };
    await publish(tenantR, TENANT_SUSPENDED, data);
    await publish(tenantR, TENANT_SUSPENDED, data);
    await stays(...live);
    expect((await on(one, R, fresh)).connected).toBe(true);
  });

  it('changes nothing when payload or envelope name another tenant than the channel', async () => {
    const lan = await signedIn(tenantA, 'Lan');
    const sockets = [await on(one, A, lan), await on(two, A, lan)];
    const at = new Date().toISOString();
    // tenant.suspended of tenant B published on A's channel, and the reverse.
    const ofB = { tenantId: tenantB, status: 'suspended', sessionCutoffAt: at, changedAt: at };
    await publish(tenantA, TENANT_SUSPENDED, ofB);
    // An envelope naming tenant A on tenant B's channel, and on A's channel naming B.
    const selected = revokedEvent(lan, 'selected', [lan.sid], null);
    await publish(tenantB, SESSIONS_REVOKED_EVENT, selected, tenantA);
    await publish(tenantA, SESSIONS_REVOKED_EVENT, selected, tenantB);
    // The right session id under another tenant's channel cuts nothing in tenant A.
    await publish(tenantB, SESSIONS_REVOKED_EVENT, selected);
    await stays(...sockets);
    expect(one.server.localSessions(tenantA).get(lan.userId)).toEqual(new Set([lan.sid]));
  });
});
