// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/portal/public';
import { phoneOrNull, portalAuth } from '../lib/portal/auth';

interface CapturedCall {
  url: URL;
  method: string;
  body: unknown;
}

function captureFetch(response: () => Response) {
  const calls: CapturedCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const text = await request.clone().text();
    calls.push({
      url: new URL(request.url),
      method: request.method,
      body: text === '' ? undefined : JSON.parse(text),
    });
    return response();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const problem = (code: string, status: number) =>
  JSON.stringify({
    type: 'about:blank',
    title: 'Error',
    status,
    code,
    instance: '/portal/auth/start',
    requestId: 'test-1',
  });

async function failureOf(fetchImpl: typeof fetch) {
  const failure = await portalAuth(fetchImpl)
    .start('0901234567', 'register')
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ApiError);
  return failure as ApiError;
}

it('resolves login on 204 with no body', async () => {
  const { fetchImpl } = captureFetch(() => new Response(null, { status: 204 }));
  await expect(portalAuth(fetchImpl).login('0901234567', 'Secret123')).resolves.toBeUndefined();
});

it('returns the accepted start response', async () => {
  const { fetchImpl } = captureFetch(
    () =>
      new Response(JSON.stringify({ status: 'accepted' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      }),
  );
  await expect(portalAuth(fetchImpl).start('0901234567', 'register')).resolves.toEqual({
    status: 'accepted',
  });
});

it.each([
  ['429 with Retry-After 30', 429, '30', 30],
  ['429 without Retry-After', 429, null, undefined],
  ['429 with Retry-After 0', 429, '0', undefined],
  ['429 with Retry-After abc', 429, 'abc', undefined],
  ['429 with Retry-After 99999', 429, '99999', undefined],
  ['503 with Retry-After 30', 503, '30', 30],
] as const)('%s', async (_name, status, retryAfter, expected) => {
  const failure = await failureOf(async () => {
    const headers: Record<string, string> = { 'content-type': 'application/problem+json' };
    if (retryAfter !== null) headers['retry-after'] = retryAfter;
    return new Response(problem('RATE_LIMITED', status), { status, headers });
  });
  expect(failure.retryAfterSeconds).toBe(expected);
});

it('sends the login body exactly and posts to /api/portal/auth/login', async () => {
  const { calls, fetchImpl } = captureFetch(() => new Response(null, { status: 204 }));
  await portalAuth(fetchImpl).login('0901234567', 'Secret123');
  expect(calls).toHaveLength(1);
  const call = calls[0]!;
  expect(call.method).toBe('POST');
  expect(call.url.pathname).toBe('/api/portal/auth/login');
  expect(call.body).toEqual({ phone: '0901234567', password: 'Secret123' });
});

it('logout() posts with no body and resolves on 204', async () => {
  const { calls, fetchImpl } = captureFetch(() => new Response(null, { status: 204 }));
  await expect(portalAuth(fetchImpl).logout()).resolves.toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.method).toBe('POST');
  expect(calls[0]!.url.pathname).toBe('/api/portal/auth/logout');
  expect(calls[0]!.body).toBeUndefined();
});

it('changePassword() posts exactly the two password fields', async () => {
  const { calls, fetchImpl } = captureFetch(() => new Response(null, { status: 204 }));
  await portalAuth(fetchImpl).changePassword('Old-pass-123', 'New-pass-456');
  expect(calls[0]!.url.pathname).toBe('/api/portal/auth/change-password');
  expect(calls[0]!.body).toEqual({ currentPassword: 'Old-pass-123', newPassword: 'New-pass-456' });
});

it('changePassword() and logout() fail with an ApiError', async () => {
  const { fetchImpl } = captureFetch(
    () =>
      new Response(problem('PORTAL_CURRENT_PASSWORD_INVALID', 400), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  );
  const a = await portalAuth(fetchImpl)
    .changePassword('x', 'y')
    .catch((error: unknown) => error);
  expect(a).toBeInstanceOf(ApiError);
  expect((a as ApiError).code).toBe('PORTAL_CURRENT_PASSWORD_INVALID');
  const b = await portalAuth(fetchImpl)
    .logout()
    .catch((error: unknown) => error);
  expect(b).toBeInstanceOf(ApiError);
});

describe('phoneOrNull', () => {
  it('normalizes a Vietnamese phone number to E.164', () => {
    expect(phoneOrNull('0901234567')).toBe('+84901234567');
  });

  it('returns undefined for an invalid phone number', () => {
    expect(phoneOrNull('12')).toBeUndefined();
  });
});
