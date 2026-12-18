// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConsentScreen } from '../components/consent-screen';
import { PortalQueryProvider } from '../lib/portal/public';

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  usePathname: () => '/dong-y',
  useRouter: () => ({ replace }),
}));

const ID = '00000000-0000-7000-8000-000000000001';
const RETURN = `/lieu-trinh/${ID}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const problem = (code: string, status: number) =>
  json({ type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' }, status);
const consents = (over: Record<string, unknown> = {}) => ({
  portalClinicalView: null,
  clinicalDataGranted: true,
  clinicalViewAllowed: false,
  currentTextVersion: 'v2',
  ...over,
});

let paths: string[];
let posts: unknown[];
let getReply: () => Response;
let postReply: () => Response;

beforeEach(() => {
  replace.mockReset();
  paths = [];
  posts = [];
  getReply = () => json(consents());
  postReply = () => json(consents({ portalClinicalView: { status: 'granted' } }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request) => {
      const path = new URL(input.url).pathname.replace(/^\/api/, '');
      paths.push(path);
      if (path === '/portal/me/consents') {
        if (input.method === 'POST') {
          posts.push(await input.clone().json());
          return postReply();
        }
        return getReply();
      }
      if (path === '/portal/public/home') return json({});
      return json({}, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = () =>
  render(
    <PortalQueryProvider>
      <ConsentScreen returnTo={RETURN} />
    </PortalQueryProvider>,
  );

it('shows the text version and both buttons without touching /clinical', async () => {
  view();
  expect(await screen.findByText('Phiên bản văn bản: v2')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Tôi đồng ý' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Để sau' })).toBeTruthy();
  expect(paths.some((p) => p.includes('/clinical'))).toBe(false);
});

it('agreeing posts the shown version then returns', async () => {
  view();
  await userEvent.click(await screen.findByRole('button', { name: 'Tôi đồng ý' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith(RETURN));
  expect(posts).toEqual([{ kind: 'portal_clinical_view', status: 'granted', textVersion: 'v2' }]);
});

it('later posts nothing and links back', async () => {
  view();
  const link = await screen.findByRole('link', { name: 'Để sau' });
  expect(link.getAttribute('href')).toBe(RETURN);
  await userEvent.click(link);
  expect(posts).toEqual([]);
});

it('a changed text shows the alert then the new version', async () => {
  postReply = () => problem('CONSENT_TEXT_CHANGED', 409);
  view();
  await screen.findByText('Phiên bản văn bản: v2');
  getReply = () => json(consents({ currentTextVersion: 'v3' }));
  await userEvent.click(screen.getByRole('button', { name: 'Tôi đồng ý' }));
  expect((await screen.findByRole('alert')).textContent).toContain('vừa được cập nhật');
  expect(await screen.findByText('Phiên bản văn bản: v3')).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
});

it('no text version configured: not ready, no agree button', async () => {
  getReply = () => json(consents({ currentTextVersion: null }));
  view();
  expect(await screen.findByText('Spa chưa sẵn sàng. Vui lòng quay lại sau.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Tôi đồng ý' })).toBeNull();
});

it('spa has not recorded clinical consent: asks for the spa', async () => {
  getReply = () => json(consents({ clinicalDataGranted: false }));
  view();
  expect(await screen.findByText(/Cần spa hỗ trợ xác nhận/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Tôi đồng ý' })).toBeNull();
});

it('already granted: no button, no post', async () => {
  getReply = () => json(consents({ portalClinicalView: { status: 'granted', textVersion: 'v2' } }));
  view();
  expect(await screen.findByText('Bạn đã đồng ý xem ảnh và chỉ số da.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Tôi đồng ý' })).toBeNull();
  expect(posts).toEqual([]);
});

it('401 shows the guest tab', async () => {
  getReply = () => problem('UNAUTHENTICATED', 401);
  view();
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(screen.queryByRole('button', { name: 'Tôi đồng ý' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('401 fetches the consents once, not in a loop', async () => {
  getReply = () => problem('UNAUTHENTICATED', 401);
  view();
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  await new Promise((r) => setTimeout(r, 200));
  expect(paths.filter((p) => p === '/portal/me/consents')).toHaveLength(1);
});

it('a server error on save shows the record error', async () => {
  postReply = () => problem('INTERNAL', 500);
  view();
  await userEvent.click(await screen.findByRole('button', { name: 'Tôi đồng ý' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Chưa lưu được');
});

it('double click sends one post', async () => {
  view();
  const button = await screen.findByRole('button', { name: 'Tôi đồng ý' });
  await userEvent.dblClick(button);
  await waitFor(() => expect(replace).toHaveBeenCalled());
  expect(posts).toHaveLength(1);
});
