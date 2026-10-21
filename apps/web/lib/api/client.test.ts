import { API_ERROR_CODES, PROBLEM_CONTENT_TYPE, type Problem } from '@spamkt/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE_URL, ApiError, createApiClient, unwrap } from './client';

// Every test injects fetch: nothing here reaches a real service.
function fakeFetch(response: () => Response) {
  const requests: Request[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    requests.push(input as Request);
    return response();
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
}

const json = (body: unknown, status: number, contentType = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': contentType } });

const notReady: Problem = {
  type: 'about:blank',
  title: 'Service Unavailable',
  status: 503,
  code: API_ERROR_CODES.NOT_READY,
  instance: '/readyz',
  requestId: 'req-123',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createApiClient', () => {
  it('returns the typed body of a successful operation', async () => {
    const { fetch, requests } = fakeFetch(() => json({ status: 'ok' }, 200));
    const client = createApiClient({ baseUrl: 'http://api.test', fetch });

    const health = await unwrap(client.GET('/healthz'));

    expect(health.status).toBe('ok');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('GET');
    expect(requests[0]?.url).toBe('http://api.test/healthz');
  });

  it('defaults to the /api prefix that Caddy strips, keeping the operation path', async () => {
    // A browser resolves the relative base URL against the page; Node's Request needs an origin.
    class PageRequest extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(
          typeof input === 'string' ? new URL(input, 'http://demo.spa.localhost') : input,
          init,
        );
      }
    }
    vi.stubGlobal('Request', PageRequest);
    const { fetch, requests } = fakeFetch(() => json({ status: 'ok' }, 200));

    await unwrap(createApiClient({ fetch }).GET('/readyz'));

    expect(API_BASE_URL).toBe('/api');
    expect(requests[0]?.url).toBe('http://demo.spa.localhost/api/readyz');
  });

  it('preserves a caller-provided base path and ignores its trailing slash', async () => {
    const { fetch, requests } = fakeFetch(() => json({ status: 'ok' }, 200));

    await unwrap(createApiClient({ baseUrl: 'http://spa.localhost/api/', fetch }).GET('/healthz'));
    await unwrap(createApiClient({ baseUrl: 'http://api:3000', fetch }).GET('/healthz'));

    expect(requests.map((request) => request.url)).toEqual([
      'http://spa.localhost/api/healthz',
      'http://api:3000/healthz',
    ]);
  });

  it('only accepts operation paths of the generated schema (checked by make lint)', async () => {
    const { fetch } = fakeFetch(() => json({ status: 'ok' }, 200));
    const client = createApiClient({ baseUrl: 'http://api.test', fetch });

    // @ts-expect-error The /api prefix belongs to the base URL, not to the operation path.
    await client.GET('/api/healthz');
  });

  it('adds no credentials or tenant header of its own', async () => {
    const { fetch, requests } = fakeFetch(() => json({ status: 'ok' }, 200));

    await unwrap(createApiClient({ baseUrl: 'http://api.test', fetch }).GET('/healthz'));

    const headers = [...(requests[0]?.headers.keys() ?? [])];
    expect(headers.filter((name) => /authorization|cookie|tenant/i.test(name))).toEqual([]);
  });
});

describe('unwrap', () => {
  it('throws an ApiError carrying the code and requestId of a problem+json response', async () => {
    const { fetch } = fakeFetch(() => json(notReady, 503, PROBLEM_CONTENT_TYPE));
    const client = createApiClient({ baseUrl: 'http://api.test', fetch });

    const error = await unwrap(client.GET('/readyz')).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      name: 'ApiError',
      status: 503,
      code: 'NOT_READY',
      requestId: 'req-123',
      problem: notReady,
    });
  });

  it('keeps the X-Request-Id header when the problem has no requestId', async () => {
    const { fetch } = fakeFetch(() => {
      const response = json({ ...notReady, requestId: '' }, 503, PROBLEM_CONTENT_TYPE);
      response.headers.set('X-Request-Id', 'req-from-header');
      return response;
    });

    const error = await unwrap(
      createApiClient({ baseUrl: 'http://api.test', fetch }).GET('/readyz'),
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'NOT_READY', requestId: 'req-from-header' });
  });

  it('derives the code from the status for a non-JSON error page', async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html', 'X-Request-Id': 'req-proxy' },
        }),
    );

    const error = await unwrap(
      createApiClient({ baseUrl: 'http://api.test', fetch }).GET('/healthz'),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 502,
      code: 'BAD_GATEWAY',
      requestId: 'req-proxy',
      problem: null,
    });
    expect((error as ApiError).message).not.toContain('<html>');
  });

  it('does not trust JSON that is not a valid Problem for this status', async () => {
    const { fetch } = fakeFetch(() =>
      json({ ...notReady, status: 404, code: 'not a code' }, 500, PROBLEM_CONTENT_TYPE),
    );

    const error = await unwrap(
      createApiClient({ baseUrl: 'http://api.test', fetch }).GET('/healthz'),
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      requestId: '',
      problem: null,
    });
  });

  it('rejects with the fetch error when the network fails', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;

    await expect(
      unwrap(createApiClient({ baseUrl: 'http://api.test', fetch }).GET('/healthz')),
    ).rejects.toThrow('fetch failed');
  });
});
