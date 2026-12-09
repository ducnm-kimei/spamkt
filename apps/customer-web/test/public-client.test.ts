// @vitest-environment jsdom
import { expect, it } from 'vitest';
import {
  ApiError,
  INVALID_RESPONSE,
  MAX_QUERY_RETRIES,
  NETWORK_ERROR,
  call,
  portalClient,
  shouldRetryQuery,
} from '../lib/portal/public';

const problem = (code: string) =>
  JSON.stringify({
    type: 'about:blank',
    title: 'Not Found',
    status: 404,
    code,
    instance: '/portal/public/home',
    requestId: 'test-1',
  });

async function failureOf(fetchImpl: typeof fetch) {
  const failure = await call(() => portalClient(fetchImpl).GET('/portal/public/home')).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ApiError);
  return failure as ApiError;
}

it('maps a problem response to its ApiError code', async () => {
  const failure = await failureOf(async () => new Response(problem('NOT_FOUND'), { status: 404 }));
  expect(failure.status).toBe(404);
  expect(failure.code).toBe('NOT_FOUND');
});

it('rejects a 200 without JSON as an invalid response', async () => {
  const failure = await failureOf(
    async () => new Response('<html>chào từ cổng captive</html>', { status: 200 }),
  );
  expect(failure.status).toBe(200);
  expect(failure.code).toBe(INVALID_RESPONSE);
});

it('maps a thrown fetch to the network error', async () => {
  const failure = await failureOf(async () => {
    throw new TypeError('Failed to fetch');
  });
  expect(failure.status).toBe(0);
  expect(failure.code).toBe(NETWORK_ERROR);
});

it('never retries a network failure or a 4xx', () => {
  expect(shouldRetryQuery(0, new ApiError(0, NETWORK_ERROR))).toBe(false);
  expect(shouldRetryQuery(0, new ApiError(404, 'NOT_FOUND'))).toBe(false);
  expect(shouldRetryQuery(0, new ApiError(429, 'RATE_LIMITED'))).toBe(false);
});

it('retries a 5xx up to MAX_QUERY_RETRIES times', () => {
  const error = new ApiError(503, 'HTTP_503');
  for (let failures = 0; failures < MAX_QUERY_RETRIES; failures += 1) {
    expect(shouldRetryQuery(failures, error)).toBe(true);
  }
  expect(shouldRetryQuery(MAX_QUERY_RETRIES, error)).toBe(false);
});
