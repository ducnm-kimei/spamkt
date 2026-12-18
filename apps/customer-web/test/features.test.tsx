// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useFeatures } from '../lib/portal/features';
import { PortalQueryProvider } from '../lib/portal/public';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <PortalQueryProvider>{children}</PortalQueryProvider>
);

const home = (features?: unknown) => ({
  spa: {
    displayName: 'Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: true,
    termsVersion: null,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [],
  serviceGroups: [],
  ...(features === undefined ? {} : { features }),
});

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function run(fetchImpl: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(fetchImpl));
  const hook = renderHook(() => useFeatures(), { wrapper });
  return hook;
}

it('is on only for a literal true', async () => {
  const { result } = await run(async () => reply(home({ phase2: true })));
  await waitFor(() => expect(result.current.pending).toBe(false));
  expect(result.current.phase2).toBe(true);
});

it.each([
  ['false', { phase2: false }],
  ['missing features', undefined],
  ['a string', { phase2: 'true' }],
])('is off for %s', async (_name, features) => {
  const { result } = await run(async () => reply(home(features)));
  await waitFor(() => expect(result.current.pending).toBe(false));
  expect(result.current.phase2).toBe(false);
});

it('is off once a closed portal answers 404', async () => {
  const { result } = await run(async () =>
    reply(
      {
        type: 'about:blank',
        title: 'Error',
        status: 404,
        code: 'PORTAL_UNAVAILABLE',
        instance: '/portal/public/home',
        requestId: 't',
      },
      404,
    ),
  );
  await waitFor(() => expect(result.current.pending).toBe(false));
  expect(result.current.phase2).toBe(false);
});

it('is off after a network error', async () => {
  const { result } = await run(async () => {
    throw new TypeError('network');
  });
  await waitFor(() => expect(result.current.pending).toBe(false), { timeout: 8000 });
  expect(result.current.phase2).toBe(false);
});

it('is off and pending while the request never resolves', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {})),
  );
  const { result } = renderHook(() => useFeatures(), { wrapper });
  expect(result.current).toEqual({ phase2: false, pending: true });
});
