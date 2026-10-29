// /api/me/sessions (S1-09e) over HTTP: own sessions only, current session handling, 401/404 cases.
import { sessionListSchema, sessionSummarySchema } from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { userSessions } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  bindHost,
  call,
  codeOf,
  json,
  openSession,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

let server: Server;
let tenantA = '';
let tenantB = '';
beforeAll(async () => {
  tenantA = await createTestTenant('Spa me sessions A');
  tenantB = await createTestTenant('Spa me sessions B');
  bindHost('ms-a.spa.localhost', tenantA);
  bindHost('ms-b.spa.localhost', tenantB);
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

const A = 'ms-a.spa.localhost';
const get = (path: string, token?: string) => call(server, 'GET', A, path, token);
const del = (path: string, token?: string) => call(server, 'DELETE', A, path, token);
const liveIds = (tenantId: string, userId: string) =>
  withTenant(tenantId, async (tx) =>
    (await tx.select().from(userSessions).where(eq(userSessions.userId, userId)))
      .filter((r) => r.revokedAt === null)
      .map((r) => r.id)
      .sort(),
  );

describe('/api/me/sessions', () => {
  it('lists the own live sessions with isCurrent, no-store, no secrets; pages by cursor', async () => {
    const me = await signedIn(tenantA, 'Lan');
    const second = await openSession(tenantA, me.userId);
    await signedIn(tenantA, 'Mai'); // someone else's session never shows
    const reply = await get('/me/sessions', me.token);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const list = sessionListSchema.parse(json(reply.text));
    expect(list.items.map((s) => [s.id, s.isCurrent])).toEqual([
      [second.sid, false],
      [me.sid, true],
    ]);
    expect(reply.text).not.toMatch(/token|digest|hash/i);
    const page1 = sessionListSchema.parse(json((await get('/me/sessions?limit=1', me.token)).text));
    expect(page1.items).toHaveLength(1);
    const page2 = sessionListSchema.parse(
      json((await get(`/me/sessions?limit=1&cursor=${page1.nextCursor}`, me.token)).text),
    );
    expect(page2.items.map((s) => s.id)).toEqual([me.sid]);
    expect(codeOf(await get('/me/sessions?limit=0', me.token))).toBe('400 BAD_REQUEST');
    expect(codeOf(await get('/me/sessions?userId=x', me.token))).toBe('400 BAD_REQUEST');
  });

  it('shows one own session; other user, other tenant, malformed and unknown ids are 404/400', async () => {
    const me = await signedIn(tenantA, 'Lan');
    const other = await signedIn(tenantA, 'Mai');
    const foreign = await signedIn(tenantB, 'Hoa');
    const ok = await get(`/me/sessions/${me.sid}`, me.token);
    expect(sessionSummarySchema.parse(json(ok.text))).toMatchObject({
      id: me.sid,
      isCurrent: true,
    });
    expect(ok.headers['cache-control']).toBe('no-store');
    for (const id of [other.sid, foreign.sid, '0190a0a0-0000-7000-8000-000000000000']) {
      expect(codeOf(await get(`/me/sessions/${id}`, me.token))).toBe('404 NOT_FOUND');
      expect(codeOf(await del(`/me/sessions/${id}`, me.token))).toBe('404 NOT_FOUND');
    }
    expect(codeOf(await get('/me/sessions/not-a-uuid', me.token))).toBe('400 BAD_REQUEST');
    expect(await liveIds(tenantA, other.userId)).toEqual([other.sid]);
    expect(await liveIds(tenantB, foreign.userId)).toEqual([foreign.sid]);
  });

  it('refuses anonymous, malformed and other-tenant tokens with 401', async () => {
    const foreign = await signedIn(tenantB, 'Hoa');
    for (const [method, path] of [
      ['GET', '/me/sessions'],
      ['GET', `/me/sessions/${foreign.sid}`],
      ['DELETE', '/me/sessions'],
      ['DELETE', `/me/sessions/${foreign.sid}`],
    ] as const) {
      expect(codeOf(await call(server, method, A, path))).toBe('401 AUTH_UNAUTHENTICATED');
      expect(await call(server, method, A, path, foreign.token)).toMatchObject({ status: 401 });
    }
    expect(await liveIds(tenantB, foreign.userId)).toEqual([foreign.sid]);
  });

  it('DELETE collection revokes the other sessions and keeps the current one working', async () => {
    const me = await signedIn(tenantA, 'Lan');
    const second = await openSession(tenantA, me.userId);
    const other = await signedIn(tenantA, 'Mai');
    const reply = await del('/me/sessions', me.token);
    expect(reply.status).toBe(204);
    expect(reply.text).toBe('');
    expect(await liveIds(tenantA, me.userId)).toEqual([me.sid]);
    expect(await liveIds(tenantA, other.userId)).toEqual([other.sid]);
    expect((await get('/me/sessions', me.token)).status).toBe(200);
    expect(codeOf(await get('/me/sessions', second.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect((await del('/me/sessions', me.token)).status).toBe(204); // idempotent
  });

  it('DELETE of another own session works; DELETE of the current one rejects its token next', async () => {
    const me = await signedIn(tenantA, 'Lan');
    const second = await openSession(tenantA, me.userId);
    expect((await del(`/me/sessions/${second.sid}`, me.token)).status).toBe(204);
    expect(codeOf(await get('/me/sessions', second.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect((await get('/me/sessions', me.token)).status).toBe(200);
    // Already revoked: 404 like GET, no second audit.
    expect(codeOf(await del(`/me/sessions/${second.sid}`, me.token))).toBe('404 NOT_FOUND');
    const third = await openSession(tenantA, me.userId);
    expect(codeOf(await del(`/me/sessions/${second.sid}`, third.token))).toBe('404 NOT_FOUND');
    const cleared = await del(`/me/sessions/${third.sid}`, third.token);
    expect(cleared.status).toBe(204);
    expect(String(cleared.headers['set-cookie'])).toMatch(/spa_refresh=;/);
    expect(codeOf(await get('/me/sessions', third.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect((await del(`/me/sessions/${me.sid}`, me.token)).status).toBe(204);
    expect(codeOf(await get('/me/sessions', me.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(await liveIds(tenantA, me.userId)).toEqual([]);
  });
});
