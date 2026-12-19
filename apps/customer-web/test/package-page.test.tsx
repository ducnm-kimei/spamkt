// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PackagePage from '../app/lieu-trinh/[id]/page';
import { PortalQueryProvider } from '../lib/portal/public';

const { notFound } = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/lieu-trinh/x',
  useRouter: () => ({ replace: vi.fn() }),
  notFound,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('answers notFound for a segment that is not a uuid', async () => {
  await expect(PackagePage({ params: Promise.resolve({ id: 'abc' }) })).rejects.toThrow(
    'NEXT_NOT_FOUND',
  );
  expect(notFound).toHaveBeenCalled();
});

it('lower-cases an upper-case uuid in the request path', async () => {
  const paths: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      paths.push(new URL((input as Request).url).pathname);
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    }),
  );
  const id = '0199F000-0000-7000-8000-00000000D101';
  render(
    <PortalQueryProvider>
      {await PackagePage({ params: Promise.resolve({ id }) })}
    </PortalQueryProvider>,
  );
  await screen.findByRole('heading', { level: 1 });
  await vi.waitFor(() => expect(paths).toContain(`/api/portal/me/packages/${id.toLowerCase()}`));
});
