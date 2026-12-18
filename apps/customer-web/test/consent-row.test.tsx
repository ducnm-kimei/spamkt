// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConsentRow } from '../components/consent-row';
import { clinicalViewKey } from '../lib/portal/clinical';
import { createPortalQueryClient } from '../lib/portal/public';

const ID = '00000000-0000-7000-8000-000000000001';
const consents = (status: 'granted' | 'withdrawn' | null, clinicalDataGranted = true) => ({
  portalClinicalView: status
    ? { status, textVersion: 'v2', recordedAt: '2026-12-18T03:00:00Z' }
    : null,
  clinicalDataGranted,
  clinicalViewAllowed: status === 'granted',
  currentTextVersion: 'v2',
});
const res = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(get: () => Response, post: () => Response = () => res(200, consents('withdrawn'))) {
  const posts: unknown[] = [];
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request) => {
      urls.push(input.url);
      if (input.method === 'POST') {
        posts.push(await input.clone().json());
        return post();
      }
      return get();
    }),
  );
  const qc = createPortalQueryClient();
  qc.setQueryData(clinicalViewKey(ID), { fake: true });
  render(
    <QueryClientProvider client={qc}>
      <ConsentRow />
    </QueryClientProvider>,
  );
  return { qc, posts, urls };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows granted with a withdraw button and sends nothing before the click', async () => {
  const { posts } = setup(() => res(200, consents('granted')));
  expect(await screen.findByText('Đã đồng ý')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Rút lại' })).toBeTruthy();
  expect(posts).toHaveLength(0);
});

it('keeps the consent when the customer picks "Giữ nguyên"', async () => {
  const { posts } = setup(() => res(200, consents('granted')));
  fireEvent.click(await screen.findByRole('button', { name: 'Rút lại' }));
  expect(screen.getByRole('group', { name: 'Rút đồng ý xem dữ liệu da?' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Giữ nguyên' }));
  expect(screen.queryByRole('group')).toBeNull();
  expect(posts).toHaveLength(0);
});

it('withdraws, shows the withdrawn state and drops cached views without calling /clinical', async () => {
  const { qc, posts, urls } = setup(() => res(200, consents('granted')));
  fireEvent.click(await screen.findByRole('button', { name: 'Rút lại' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rút đồng ý' }));
  expect(await screen.findByText('Đã rút đồng ý')).toBeTruthy();
  expect(posts).toEqual([{ kind: 'portal_clinical_view', status: 'withdrawn' }]);
  expect(screen.getByRole('link', { name: 'Đồng ý xem' }).getAttribute('href')).toBe('/dong-y');
  expect(qc.getQueryData(clinicalViewKey(ID))).toBeUndefined();
  expect(urls.filter((u) => u.includes('/clinical'))).toHaveLength(0);
});

it('sends one POST when "Rút đồng ý" is clicked twice', async () => {
  const { posts } = setup(() => res(200, consents('granted')));
  fireEvent.click(await screen.findByRole('button', { name: 'Rút lại' }));
  const yes = screen.getByRole('button', { name: 'Rút đồng ý' });
  fireEvent.click(yes);
  fireEvent.click(yes);
  await screen.findByText('Đã rút đồng ý');
  expect(posts).toHaveLength(1);
});

it('can withdraw again after "Giữ nguyên" was clicked while a POST that then failed was pending', async () => {
  const posts: unknown[] = [];
  let rejectFirst: (e: Error) => void = () => {};
  let call = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request) => {
      if (input.method === 'POST') {
        posts.push(await input.clone().json());
        call += 1;
        if (call === 1) {
          return new Promise<Response>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return res(500, { code: 'X' });
      }
      return res(200, consents('granted'));
    }),
  );
  render(
    <QueryClientProvider client={createPortalQueryClient()}>
      <ConsentRow />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Rút lại' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rút đồng ý' }));
  await waitFor(() => expect(posts).toHaveLength(1));
  fireEvent.click(screen.getByRole('button', { name: 'Giữ nguyên' }));
  rejectFirst(new Error('network'));
  await new Promise((r) => setTimeout(r, 20));
  fireEvent.click(screen.getByRole('button', { name: 'Rút lại' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rút đồng ý' }));
  await waitFor(() => expect(posts).toHaveLength(2));
});

it('shows an alert and keeps the confirmation when the POST fails', async () => {
  setup(
    () => res(200, consents('granted')),
    () =>
      res(500, {
        type: 'about:blank',
        title: 'E',
        status: 500,
        code: 'X',
        instance: '/x',
        requestId: 't',
      }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Rút lại' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rút đồng ý' }));
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Chưa rút được đồng ý. Vui lòng thử lại.',
  );
  expect(screen.getByRole('group')).toBeTruthy();
});

it.each([
  ['withdrawn', consents('withdrawn'), 'Đã rút đồng ý', true],
  ['none', consents(null), 'Chưa đồng ý', true],
  ['spa not confirmed', consents(null, false), 'Cần spa xác nhận', false],
] as const)('shows %s', async (_n, body, text, link) => {
  setup(() => res(200, body));
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Đồng ý xem' }) !== null).toBe(link);
  expect(screen.queryByRole('button')).toBeNull();
});

it('still lets the customer withdraw a granted view consent when the spa clinical consent is off', async () => {
  const { posts } = setup(() => res(200, consents('granted', false)));
  expect(await screen.findByText('Đã đồng ý')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Rút lại' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rút đồng ý' }));
  expect(await screen.findByText('Đã rút đồng ý')).toBeTruthy();
  expect(posts).toEqual([{ kind: 'portal_clinical_view', status: 'withdrawn' }]);
});

it.each([
  ['404', () => res(404, { code: 'PORTAL_UNAVAILABLE' })],
  ['wrong shape', () => res(200, {})],
])('renders nothing on %s', async (_n, get) => {
  const { urls } = setup(get);
  await waitFor(() => expect(urls.length).toBeGreaterThan(0));
  await new Promise((r) => setTimeout(r, 20));
  expect(document.body.textContent).toBe('');
});
