import { describe, expect, it, vi } from 'vitest';
import { unwrap } from '../lib/api/client';
import { AuthSession, type AuthChange } from '../lib/auth/session';

// No test reaches a real service: every request goes to a scripted fetch.
const BASE = 'http://api.test';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const problem = (status: number, code: string) =>
  json({ type: 'about:blank', title: 'x', status, code, instance: '/x', requestId: 'r' }, status);
const token = (accessToken: string) => json({ accessToken, tokenType: 'Bearer', expiresIn: 900 });

interface Seen {
  method: string;
  path: string;
  auth: string | null;
  body: string;
}

function setup(handler: (seen: Seen, n: number) => Response | Promise<Response>) {
  const calls: Seen[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const seen: Seen = {
      method: request.method,
      path: new URL(request.url).pathname,
      auth: request.headers.get('Authorization'),
      body: await request.text(),
    };
    calls.push(seen);
    return handler(seen, calls.length);
  }) as unknown as typeof globalThis.fetch;
  const changes: AuthChange[] = [];
  const session = new AuthSession({ fetch, baseUrl: BASE, onChange: (c) => changes.push(c) });
  return { session, calls, changes };
}

describe('AuthSession', () => {
  it('starts unknown, and ensure() signs in from the refresh cookie', async () => {
    const { session, calls } = setup(() => token('A1'));
    expect(session.getStatus()).toBe('unknown');
    expect(await session.ensure()).toBe('authenticated');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /auth/refresh']);
  });

  it('is anonymous when the refresh cookie is refused', async () => {
    const { session, changes } = setup(() => problem(401, 'AUTH_REFRESH_INVALID'));
    expect(await session.ensure()).toBe('anonymous');
    expect(changes).toEqual(['ended']);
  });

  it('is unavailable (not signed out) when the server cannot be reached, and can retry', async () => {
    let up = false;
    const { session } = setup(() => {
      if (!up) throw new TypeError('Failed to fetch');
      return token('A1');
    });
    expect(await session.ensure()).toBe('unavailable');
    up = true;
    expect(await session.ensure()).toBe('authenticated');
  });

  it('shares one refresh between parallel callers (StrictMode, many requests)', async () => {
    const { session, calls } = setup(async () => token('A1'));
    await Promise.all([session.ensure(), session.ensure(), session.refresh()]);
    expect(calls.filter((c) => c.path === '/auth/refresh')).toHaveLength(1);
  });

  it('sends the Bearer token and nothing else on a normal call', async () => {
    const { session, calls } = setup((seen) =>
      seen.path === '/me' ? json({ ok: true }) : token('A1'),
    );
    await session.ensure();
    await session.api().GET('/me');
    expect(calls[1]).toMatchObject({ path: '/me', auth: 'Bearer A1' });
  });

  it('refreshes once on a 401 and repeats the request, body included', async () => {
    const { session, calls } = setup((seen) => {
      if (seen.path === '/auth/refresh') return token(calls.length > 3 ? 'A3' : 'A2');
      if (seen.auth === 'Bearer A1') return problem(401, 'AUTH_TOKEN_EXPIRED');
      return new Response(null, { status: 204 });
    });
    session.establish('A1');
    const { response } = await session.api().POST('/me/password', {
      body: { currentPassword: 'old-secret', newPassword: 'new-secret-123' },
    });
    expect(response.status).toBe(204);
    expect(calls.map((c) => `${c.path} ${c.auth}`)).toEqual([
      '/me/password Bearer A1',
      '/auth/refresh null',
      '/me/password Bearer A2',
    ]);
    expect(calls[2]!.body).toBe(calls[0]!.body);
    expect(calls[2]!.body).toContain('new-secret-123');
  });

  it('makes parallel 401s share one refresh', async () => {
    const { session, calls } = setup((seen) => {
      if (seen.path === '/auth/refresh') return token('A2');
      return seen.auth === 'Bearer A1' ? problem(401, 'AUTH_TOKEN_EXPIRED') : json({ ok: 1 });
    });
    session.establish('A1');
    const api = session.api();
    const results = await Promise.all([api.GET('/me'), api.GET('/me/sessions'), api.GET('/me')]);
    expect(results.map((r) => r.response.status)).toEqual([200, 200, 200]);
    expect(calls.filter((c) => c.path === '/auth/refresh')).toHaveLength(1);
  });

  it('ends the session when the refresh is refused, and returns the original 401', async () => {
    const { session, changes } = setup((seen) =>
      seen.path === '/auth/refresh'
        ? problem(401, 'AUTH_REFRESH_INVALID')
        : problem(401, 'AUTH_TOKEN_EXPIRED'),
    );
    session.establish('A1');
    const { response } = await session.api().GET('/me');
    expect(response.status).toBe(401);
    expect(session.getStatus()).toBe('anonymous');
    expect(changes).toEqual(['established', 'ended']);
  });

  it('keeps the session when the refresh fails for a transient reason', async () => {
    const { session } = setup((seen) =>
      seen.path === '/auth/refresh'
        ? problem(503, 'NOT_READY')
        : problem(401, 'AUTH_TOKEN_EXPIRED'),
    );
    session.establish('A1');
    const { response } = await session.api().GET('/me');
    expect(response.status).toBe(401);
    expect(session.getStatus()).toBe('authenticated');
  });

  it('refreshes only once per request: a 401 after the retry ends the session', async () => {
    const { session, calls } = setup((seen) =>
      seen.path === '/auth/refresh' ? token('A2') : problem(401, 'AUTH_UNAUTHENTICATED'),
    );
    session.establish('A1');
    await session.api().GET('/me');
    expect(calls.filter((c) => c.path === '/auth/refresh')).toHaveLength(1);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('does not refresh for public calls (a wrong password is a 401, not an expired token)', async () => {
    const { session, calls } = setup(() => problem(401, 'AUTH_INVALID_CREDENTIALS'));
    await expect(
      unwrap(session.publicApi().POST('/auth/login', { body: { identifier: 'a', password: 'b' } })),
    ).rejects.toMatchObject({ status: 401, code: 'AUTH_INVALID_CREDENTIALS' });
    expect(calls).toHaveLength(1);
  });

  it('ignores a refresh that finishes after the identity changed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { session } = setup(async () => {
      await gate;
      return token('OLD');
    });
    const pending = session.refresh();
    session.end();
    release();
    await pending;
    expect(session.getStatus()).toBe('anonymous');
  });

  it('logout drops the session first and calls the server with the token', async () => {
    const { session, calls, changes } = setup(() => new Response(null, { status: 204 }));
    session.establish('A1');
    await session.logout();
    expect(session.getStatus()).toBe('anonymous');
    expect(calls).toMatchObject([{ path: '/auth/logout', auth: 'Bearer A1' }]);
    expect(changes).toEqual(['established', 'ended']);
  });

  it('logout still signs out locally when the server is unreachable', async () => {
    const { session } = setup(() => {
      throw new TypeError('Failed to fetch');
    });
    session.establish('A1');
    await session.logout();
    expect(session.getStatus()).toBe('anonymous');
  });

  it('keeps the token out of storage', () => {
    const store = new Map<string, string>();
    const storage = { setItem: (k: string, v: string) => store.set(k, v) };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    const { session } = setup(() => token('A1'));
    session.establish('SECRET-TOKEN');
    expect(store.size).toBe(0);
    vi.unstubAllGlobals();
  });
});
