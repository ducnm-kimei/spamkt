// The Socket.IO server end to end (S2-15a; US-INB-07; brainstorm D1-D3): a real server built by
// createApp on 127.0.0.1:0 over the Compose Postgres/Valkey, a socket.io-client in Node choosing
// the Host. Rooms, refusals as connect_error codes, WebSocket only, the path, no client event
// handler, the 1 KiB frame limit, the per-user socket cap, a clean app.close() and a log free of
// the token, the scheme and the Host.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { revokeSession } from '../../src/modules/auth/sessions.repository.js';
import { signAccessToken } from '../../src/modules/auth/token.service.js';
import {
  REALTIME_MAX_SOCKETS_PER_USER,
  sessionRoom,
  tenantRoom,
  userRoom,
} from '../../src/modules/realtime/realtime.server.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  bindRealtimeHost,
  type ConnectOptions,
  connectSocket,
  outcomeOf,
  pause,
  type RealtimeHarness,
  startRealtime,
  waitDisconnect,
} from '../support/realtime-client.js';
import { config, signedIn, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const A = 'rth-a.spa.localhost';
const B = 'rth-b.spa.localhost';
const PLATFORM = 'rth-admin.spa.localhost';
let h: RealtimeHarness;
let tenantA = '';
let lan: SignedIn;

beforeAll(async () => {
  tenantA = await createTestTenant('Spa realtime http A');
  const tenantB = await createTestTenant('Spa realtime http B');
  bindRealtimeHost(A, tenantA);
  bindRealtimeHost(B, tenantB);
  bindRealtimeHost(PLATFORM, tenantA); // only the platform-host rule may refuse it
  lan = await signedIn(tenantA, 'Lan');
  h = await startRealtime({ config: { ...config, platformHost: PLATFORM } });
});
afterAll(async () => {
  await h?.app.close();
  await closeDatabase();
});

const connect = (token: string | undefined, host = A, opts: ConnectOptions = {}) =>
  connectSocket(h.port, host, token, opts);

describe('Socket.IO handshake', () => {
  it('connects a live session into exactly its tenant, user and session rooms', async () => {
    const socket = await connect(lan.token);
    const [seen] = (await h.server.io!.local.fetchSockets()).filter((s) => s.id === socket.id);
    expect(seen).toBeDefined();
    expect(new Set(seen!.rooms)).toEqual(
      new Set([
        seen!.id, // Socket.IO's own room of every socket
        tenantRoom(tenantA),
        userRoom(tenantA, lan.userId),
        sessionRoom(tenantA, lan.sid),
      ]),
    );
    expect(h.server.localSessions(tenantA).get(lan.userId)).toEqual(new Set([lan.sid]));
  });

  it('refuses as connect_error codes: other tenant, expired, revoked, platform host', async () => {
    expect(await outcomeOf(connect(lan.token, B))).toBe('AUTH_UNAUTHENTICATED');
    const past = Date.now() - (config.auth!.accessTokenTtlSeconds + 60) * 1000;
    const subject = { tid: tenantA, sub: lan.userId, sid: lan.sid };
    const expired = await signAccessToken(config.auth!, subject, past);
    expect(await outcomeOf(connect(expired))).toBe('AUTH_TOKEN_EXPIRED');
    const gone = await signedIn(tenantA, 'Mai');
    await withTenant(tenantA, (tx) => revokeSession(tx, gone.sid, 'self'));
    expect(await outcomeOf(connect(gone.token))).toBe('AUTH_UNAUTHENTICATED');
    expect(await outcomeOf(connect(lan.token, PLATFORM))).toBe('AUTH_UNAUTHENTICATED');
    expect(await outcomeOf(connect(undefined))).toBe('AUTH_UNAUTHENTICATED');
    const inQuery = { query: { token: lan.token } };
    expect(await outcomeOf(connect(undefined, A, inQuery))).toBe('AUTH_UNAUTHENTICATED');
    const inHeader = { headers: { authorization: `Bearer ${lan.token}` } };
    expect(await outcomeOf(connect(undefined, A, inHeader))).toBe('AUTH_UNAUTHENTICATED');
    const foreign = { headers: { origin: `http://${B}:${h.port}` } };
    expect(await outcomeOf(connect(lan.token, A, foreign))).toBe('AUTH_UNAUTHENTICATED');
  });

  it('serves WebSocket only, on /socket.io only', async () => {
    const polling = await outcomeOf(connect(lan.token, A, { transports: ['polling'] }));
    expect(polling).not.toBe('connected');
    expect(await outcomeOf(connect(lan.token, A, { path: '/other' }))).not.toBe('connected');
    expect(await outcomeOf(connect(lan.token))).toBe('connected');
  });
});

describe('Socket.IO connection', () => {
  it('ignores client events: nothing happens, the server stays healthy', async () => {
    const socket = await connect(lan.token);
    socket.emit('anything', { conversationId: 'x' });
    socket.emit('disconnect_me');
    await pause(200);
    expect(socket.connected).toBe(true);
    const second = await connect(lan.token);
    expect(second.connected).toBe(true);
  });

  it('disconnects a socket that sends a frame larger than 1 KiB', async () => {
    const socket = await connect(lan.token);
    const other = await connect(lan.token);
    socket.emit('x', 'a'.repeat(2048));
    expect(await waitDisconnect(socket, 2_000)).toBeLessThan(2_000);
    await pause(100);
    expect(other.connected).toBe(true);
  });

  it(`refuses socket ${REALTIME_MAX_SOCKETS_PER_USER + 1} of a user; others connect`, async () => {
    const heavy = await signedIn(tenantA, 'Hoa');
    for (let i = 0; i < REALTIME_MAX_SOCKETS_PER_USER; i++) await connect(heavy.token);
    expect(await outcomeOf(connect(heavy.token))).toBe('REALTIME_TOO_MANY_CONNECTIONS');
    const light = await signedIn(tenantA, 'Đào');
    expect(await outcomeOf(connect(light.token))).toBe('connected');
  });

  it('app.close() disconnects every socket, within 5 s, without an error', async () => {
    const own = await startRealtime();
    const one = await connectSocket(own.port, A, lan.token);
    const two = await connectSocket(own.port, A, lan.token);
    const started = performance.now();
    await expect(own.app.close()).resolves.toBeUndefined();
    expect(performance.now() - started).toBeLessThan(5_000);
    await waitDisconnect(one, 2_000);
    await waitDisconnect(two, 2_000);
    expect(own.server.io).toBeUndefined();
  });

  it('never logs the token, the Bearer scheme or the Host', () => {
    const logs = h.logs();
    expect(logs).not.toContain(lan.token);
    expect(logs).not.toMatch(/bearer/i);
    expect(logs).not.toContain(A);
    expect(logs).not.toContain(B);
  });
});
