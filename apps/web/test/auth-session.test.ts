import { describe, expect, it, vi } from 'vitest';
import { unwrap } from '../lib/api/client';
import { AuthSession, type AuthChange, type AuthSessionOptions } from '../lib/auth/session';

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

function setup(
  handler: (seen: Seen, n: number) => Response | Promise<Response>,
  extra: Pick<AuthSessionOptions, 'beforeLogout' | 'kind'> = {},
) {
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
  const session = new AuthSession({
    ...extra,
    fetch,
    baseUrl: BASE,
    onChange: (c) => changes.push(c),
  });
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

  it('logout calls the server with the token, then drops the session', async () => {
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

  it('logout renews an expired access token so the server can revoke the refresh cookie', async () => {
    const { session, calls } = setup((seen) => {
      if (seen.path === '/auth/refresh') return token('A2');
      return seen.auth === 'Bearer A1'
        ? problem(401, 'AUTH_TOKEN_EXPIRED')
        : new Response(null, { status: 204 });
    });
    session.establish('A1');
    await session.logout();
    expect(calls.map((c) => `${c.path} ${c.auth}`)).toEqual([
      '/auth/logout Bearer A1',
      '/auth/refresh null',
      '/auth/logout Bearer A2',
    ]);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('logout with no token in memory exchanges the cookie first, then revokes it', async () => {
    const { session, calls } = setup((seen) =>
      seen.path === '/auth/refresh' ? token('A2') : new Response(null, { status: 204 }),
    );
    await session.logout();
    expect(calls.map((c) => `${c.path} ${c.auth}`)).toEqual([
      '/auth/refresh null',
      '/auth/logout Bearer A2',
    ]);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('logout with a dead cookie and no token ends locally without calling logout', async () => {
    const { session, calls } = setup(() => problem(401, 'AUTH_REFRESH_INVALID'));
    await session.logout();
    expect(calls.map((c) => c.path)).toEqual(['/auth/refresh']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('never replays a 401 with the token of another identity', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { session, calls } = setup(async (seen) => {
      if (seen.path === '/me') {
        await gate;
        return problem(401, 'AUTH_TOKEN_EXPIRED');
      }
      return token('A2');
    });
    session.establish('USER-A');
    const pending = session.api().GET('/me');
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    session.end();
    session.establish('USER-B');
    release();
    const { response } = await pending;
    expect(response.status).toBe(401);
    expect(calls.map((c) => c.path)).toEqual(['/me']);
    expect(session.getStatus()).toBe('authenticated');
  });

  it('does not join a refresh that started for the previous identity', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { session, calls } = setup(async (_seen, n) => {
      if (n === 1) await gate;
      return token(n === 1 ? 'OLD' : 'NEW');
    });
    const first = session.refresh();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    session.establish('USER-B');
    const second = session.refresh();
    await second;
    expect(calls).toHaveLength(2);
    release();
    await first;
    // Neither answer replaced the identity that logged in meanwhile.
    expect(session.getStatus()).toBe('authenticated');
  });

  it('treats a 403 refresh (not same-origin, proxy) as transient: the session survives', async () => {
    const { session, changes } = setup((seen) =>
      seen.path === '/auth/refresh'
        ? problem(403, 'FORBIDDEN')
        : problem(401, 'AUTH_TOKEN_EXPIRED'),
    );
    session.establish('A1');
    const { response } = await session.api().GET('/me');
    expect(response.status).toBe(401);
    expect(session.getStatus()).toBe('authenticated');
    expect(changes).toEqual(['established']);
  });

  it('a 403 refresh on page load is "unavailable", not signed out', async () => {
    const { session, changes } = setup(() => problem(403, 'FORBIDDEN'));
    expect(await session.ensure()).toBe('unavailable');
    expect(changes).toEqual([]);
  });

  it('exposes the in-memory access token to the realtime handshake only while signed in', () => {
    const { session } = setup(() => token('A1'));
    expect(session.accessToken()).toBeNull();
    session.establish('T');
    expect(session.accessToken()).toBe('T');
    session.end();
    expect(session.accessToken()).toBeNull();
  });

  it('bumps identityGeneration on establish and end, not on a refresh', async () => {
    const { session } = setup(() => token('A2'));
    const start = session.identityGeneration();
    session.establish('A1');
    expect(session.identityGeneration()).toBe(start + 1);
    expect(await session.refresh()).toBe('ok');
    expect(session.identityGeneration()).toBe(start + 1);
    session.end();
    expect(session.identityGeneration()).toBe(start + 2);
  });

  it('end() is idempotent and clears the token before telling anyone', () => {
    const { session, changes } = setup(() => token('A1'));
    session.end();
    session.end();
    expect(changes).toEqual(['ended']);
    const order: string[] = [];
    const watcher = new AuthSession({
      fetch: (async () => token('A1')) as unknown as typeof globalThis.fetch,
      baseUrl: BASE,
      onChange: () => order.push(`change:${watcher.getStatus()}`),
    });
    watcher.establish('A1');
    watcher.end();
    expect(order).toEqual(['change:unknown', 'change:authenticated']);
  });

  it('keeps the token out of every browser store', async () => {
    const writes: string[] = [];
    const storage = { setItem: (k: string) => writes.push(`storage:${k}`) };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('document', {
      set cookie(value: string) {
        writes.push(`cookie:${value}`);
      },
    });
    const { session } = setup((seen) =>
      seen.path === '/auth/refresh' ? token('SECRET-2') : new Response(null, { status: 204 }),
    );
    session.establish('SECRET-TOKEN');
    await session.refresh();
    await session.logout();
    expect(writes).toEqual([]);
    vi.unstubAllGlobals();
  });
});

// S3-19d (US-PUSH-08; brainstorm §3.5; invariants 7, 10, WSM lesson 9): the browser drops its push
// subscription before the server logout, and nothing it does can block or fail the logout.
describe('AuthSession beforeLogout', () => {
  const noContent = () => new Response(null, { status: 204 });

  it('finishes before the logout request is sent', async () => {
    const order: string[] = [];
    const { session } = setup(
      (seen) => {
        order.push(`fetch ${seen.path}`);
        return noContent();
      },
      {
        beforeLogout: async () => {
          order.push('before:start');
          await new Promise((r) => setTimeout(r, 5));
          order.push('before:end');
        },
      },
    );
    session.establish('A1');
    await session.logout();
    expect(order).toEqual(['before:start', 'before:end', 'fetch /auth/logout']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('push service down'))],
    [
      'throws synchronously',
      (): Promise<void> => {
        throw new Error('no service worker');
      },
    ],
  ])('still logs out on the server and locally when it %s', async (_name, beforeLogout) => {
    const hook = vi.fn(beforeLogout);
    const { session, calls, changes } = setup(noContent, { beforeLogout: hook });
    session.establish('A1');
    await expect(session.logout()).resolves.toBeUndefined();
    expect(hook).toHaveBeenCalledOnce();
    expect(calls).toMatchObject([{ method: 'POST', path: '/auth/logout', auth: 'Bearer A1' }]);
    expect(session.getStatus()).toBe('anonymous');
    expect(changes).toEqual(['established', 'ended']);
  });

  it('runs on the no-token path whose refresh is refused, without calling logout', async () => {
    const order: string[] = [];
    const { session, calls } = setup(
      (seen) => {
        order.push(`fetch ${seen.path}`);
        return problem(401, 'AUTH_REFRESH_INVALID');
      },
      {
        beforeLogout: async () => {
          order.push('before');
        },
      },
    );
    await session.logout();
    expect(order).toEqual(['fetch /auth/refresh', 'before']);
    expect(calls.map((c) => c.path)).toEqual(['/auth/refresh']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('runs on the no-token path whose refresh succeeds, before the logout request', async () => {
    const order: string[] = [];
    const { session } = setup(
      (seen) => {
        order.push(`fetch ${seen.path}`);
        return seen.path === '/auth/refresh' ? token('A2') : noContent();
      },
      {
        beforeLogout: async () => {
          order.push('before');
        },
      },
    );
    await session.logout();
    expect(order).toEqual(['fetch /auth/refresh', 'before', 'fetch /auth/logout']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('runs for a platform session too (the provider decides whether to pass it)', async () => {
    const order: string[] = [];
    const { session } = setup(
      (seen) => {
        order.push(`fetch ${seen.path}`);
        return noContent();
      },
      {
        kind: 'platform',
        beforeLogout: async () => {
          order.push('before');
        },
      },
    );
    session.establish('P1');
    await session.logout();
    expect(order).toEqual(['before', 'fetch /platform/auth/logout']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('runs once per logout', async () => {
    const hook = vi.fn(async () => undefined);
    const { session } = setup(noContent, { beforeLogout: hook });
    session.establish('A1');
    await session.logout();
    expect(hook).toHaveBeenCalledOnce();
  });
});
