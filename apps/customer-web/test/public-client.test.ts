// @vitest-environment jsdom
import { expect, it } from 'vitest';
import {
  ApiError,
  INVALID_RESPONSE,
  NETWORK_ERROR,
  call,
  portalClient,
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
