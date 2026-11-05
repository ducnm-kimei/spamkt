// authenticateHandshake (S2-15a; US-INB-07; invariants 1, 2, 7) against the real database: the
// checks of AuthGuard for a Socket.IO upgrade. A host -> tenant stub resolver as in
// session-http.ts, plus one that fails like an unreachable database. Requests are plain objects
// with the fields the handshake reads (headers, headersDistinct, url); fresh UUID v7 tenants.
import type { IncomingMessage } from 'node:http';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { users } from '../../src/db/schema/index.js';
import { revokeSession } from '../../src/modules/auth/sessions.repository.js';
import { signAccessToken } from '../../src/modules/auth/token.service.js';
import {
  authenticateHandshake,
  type HandshakeDeps,
  REALTIME_TOKEN_MAX_LENGTH,
} from '../../src/modules/realtime/realtime-auth.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { TenantResolver } from '../../src/platform/tenant/tenant.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { bindRealtimeHost, stubResolver } from '../support/realtime-client.js';
import { config, signedIn, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const A = 'rta-a.spa.localhost';
const B = 'rta-b.spa.localhost';
const S = 'rta-s.spa.localhost';
const PLATFORM = 'rta-admin.spa.localhost';
const jwt = config.auth!;
const deps: HandshakeDeps = { resolver: stubResolver, platformHost: PLATFORM, jwt };
const refused = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
const downResolver: TenantResolver = { resolve: () => Promise.reject(refused) };

let tenantA = '';
let tenantS = '';
let lan: SignedIn;

beforeAll(async () => {
  tenantA = await createTestTenant('Spa realtime auth A');
  const tenantB = await createTestTenant('Spa realtime auth B');
  tenantS = await createTestTenant('Spa realtime auth suspended');
  bindRealtimeHost(A, tenantA);
  bindRealtimeHost(B, tenantB);
  bindRealtimeHost(S, tenantS);
  bindRealtimeHost(PLATFORM, tenantA); // only the platform-host rule may refuse it
  lan = await signedIn(tenantA, 'Lan');
});
afterAll(closeDatabase);

/** The fields of an upgrade request the handshake reads. */
function request(
  host: string | undefined,
  extra: { origin?: string; authorization?: string; url?: string } = {},
): IncomingMessage {
  const headers: Record<string, string> = {};
  if (host !== undefined) headers.host = host;
  if (extra.origin !== undefined) headers.origin = extra.origin;
  if (extra.authorization !== undefined) headers.authorization = extra.authorization;
  const headersDistinct = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]]));
  return { headers, headersDistinct, url: extra.url ?? '/socket.io/?EIO=4' } as never;
}
const code = async (req: IncomingMessage, auth: unknown, d: HandshakeDeps = deps) => {
  const outcome = await authenticateHandshake(req, auth, d);
  return outcome.ok ? 'ok' : outcome.code;
};

describe('authenticateHandshake', () => {
  it('accepts a live session: the principal is the token’s', async () => {
    const outcome = await authenticateHandshake(request(`${A}:3000`), { token: lan.token }, deps);
    expect(outcome).toEqual({
      ok: true,
      principal: { tenantId: tenantA, userId: lan.userId, sessionId: lan.sid },
    });
  });

  it('takes the token from auth.token only', async () => {
    const host = `${A}:3000`;
    for (const auth of [
      undefined,
      null,
      'token',
      [lan.token],
      {},
      { token: 42 },
      { token: '' },
      { token: 'x'.repeat(REALTIME_TOKEN_MAX_LENGTH + 1) },
      { Token: lan.token },
    ]) {
      expect(await code(request(host), auth)).toBe('AUTH_UNAUTHENTICATED');
    }
    const inQuery = request(host, { url: `/socket.io/?EIO=4&token=${lan.token}` });
    expect(await code(inQuery, {})).toBe('AUTH_UNAUTHENTICATED');
    const inHeader = request(host, { authorization: `Bearer ${lan.token}` });
    expect(await code(inHeader, {})).toBe('AUTH_UNAUTHENTICATED');
  });

  it('refuses a malformed token and says AUTH_TOKEN_EXPIRED only for an expired one', async () => {
    const host = `${A}:3000`;
    expect(await code(request(host), { token: 'not.a.jwt' })).toBe('AUTH_UNAUTHENTICATED');
    expect(await code(request(host), { token: `${lan.token}x` })).toBe('AUTH_UNAUTHENTICATED');
    const past = Date.now() - (jwt.accessTokenTtlSeconds + 60) * 1000;
    const subject = { tid: tenantA, sub: lan.userId, sid: lan.sid };
    const expired = await signAccessToken(jwt, subject, past);
    expect(await code(request(host), { token: expired })).toBe('AUTH_TOKEN_EXPIRED');
  });

  it("refuses a token of tenant A on tenant B's host, an unknown host and the platform host", async () => {
    const auth = { token: lan.token };
    expect(await code(request(`${B}:3000`), auth)).toBe('AUTH_UNAUTHENTICATED');
    expect(await code(request('nobody.spa.localhost'), auth)).toBe('AUTH_UNAUTHENTICATED');
    expect(await code(request(undefined), auth)).toBe('AUTH_UNAUTHENTICATED');
    expect(await code(request('127.0.0.1:3000'), auth)).toBe('AUTH_UNAUTHENTICATED');
    expect(await code(request(`${PLATFORM}:3000`), auth)).toBe('AUTH_UNAUTHENTICATED');
    expect(await code(request(PLATFORM), auth)).toBe('AUTH_UNAUTHENTICATED');
  });

  it('checks an Origin against the Host when one is sent', async () => {
    const host = `${A}:3000`;
    const auth = { token: lan.token };
    for (const origin of [
      `http://${B}:3000`,
      'null',
      `http://${A}:3001`,
      `http://${A}`,
      `ftp://${A}:3000`,
      'not a url',
    ]) {
      expect([origin, await code(request(host, { origin }), auth)]).toEqual([
        origin,
        'AUTH_UNAUTHENTICATED',
      ]);
    }
    expect(await code(request(host, { origin: `http://${A}:3000` }), auth)).toBe('ok');
    const upper = `https://${A.toUpperCase()}:3000`;
    expect(await code(request(host, { origin: upper }), auth)).toBe('ok');
    expect(await code(request(host), auth)).toBe('ok');
  });

  it('refuses a revoked session, a disabled user and a suspended tenant', async () => {
    const revoked = await signedIn(tenantA, 'Mai');
    await withTenant(tenantA, (tx) => revokeSession(tx, revoked.sid, 'self'));
    expect(await code(request(A), { token: revoked.token })).toBe('AUTH_UNAUTHENTICATED');

    const disabled = await signedIn(tenantA, 'Hoa');
    await withTenant(tenantA, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, disabled.userId)),
    );
    expect(await code(request(A), { token: disabled.token })).toBe('AUTH_UNAUTHENTICATED');

    const owner = await signedIn(tenantS, 'Đào');
    expect(await code(request(S), { token: owner.token })).toBe('ok');
    await setTenantStatus(tenantS, 'suspended');
    expect(await code(request(S), { token: owner.token })).toBe('AUTH_UNAUTHENTICATED');
  });

  it('answers SERVICE_UNAVAILABLE when tenant resolution cannot reach the database', async () => {
    const down = { ...deps, resolver: downResolver };
    expect(await code(request(A), { token: lan.token }, down)).toBe('SERVICE_UNAVAILABLE');
    const failing: TenantResolver = { resolve: () => Promise.reject(new Error('boom')) };
    const other = { ...deps, resolver: failing };
    expect(await code(request(A), { token: lan.token }, other)).toBe('AUTH_UNAUTHENTICATED');
  });
});
