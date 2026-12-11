// @vitest-environment jsdom
// S3-18h; US-CUS-08; brainstorm §3.9; invariants 2, 3, 7, 8: the "Đồng ý" tab. Buttons follow
// customer.clinical.note and the text version; the server checks the branch; nothing edits history.
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsentTab } from '../components/customers/consent-tab';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/khach-hang',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

beforeEach(() => polyfillDialog());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const ID = uid(70);
const BRANCH = uid(3);
const FIRST = uid(2); // branches[0] of ownerMe: the dialog's default

const meWith = (...permissions: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(permissions.map((p) => [p, SCOPE])),
});
const entry = (status: 'granted' | 'withdrawn', over: Record<string, unknown> = {}) => ({
  id: uid(80),
  status,
  textVersion: 'v1',
  method: 'staff_attested',
  branchId: BRANCH,
  recordedBy: { id: uid(4), name: 'Lễ Tân A' },
  recordedAt: '2026-10-05T03:00:00.000Z',
  ...over,
});
const consents = (effective: unknown, over: Record<string, unknown> = {}) => ({
  customerId: ID,
  effective,
  currentTextVersion: 'v2',
  history: effective ? [effective] : [],
  ...over,
});

function setup(me: unknown, body: unknown, post?: (c: Call) => Response, client?: QueryClient) {
  const calls = mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/customers/${ID}/consents`) {
      return c.method === 'POST' ? (post?.(c) ?? json(body, 201)) : json(body);
    }
    return undefined;
  });
  renderScreen(<ConsentTab customerId={ID} />, client);
  return calls;
}

describe('consent tab', () => {
  it.each([
    ['granted', 'Đã đồng ý', 'Ghi nhận rút đồng ý'],
    ['withdrawn', 'Đã rút đồng ý', 'Ghi nhận đồng ý'],
    [null, 'Chưa có đồng ý', 'Ghi nhận đồng ý'],
  ] as const)(
    'status %s shows its badge; only the note permission gets %s',
    async (status, badge, button) => {
      const effective = status === null ? null : entry(status);
      setup(meWith('customer.view', 'customer.clinical.note'), consents(effective));
      expect((await screen.findAllByText(badge, { selector: 'span' })).length).toBeGreaterThan(0);
      expect(await screen.findByRole('button', { name: button })).toBeTruthy();
      cleanup();
      vi.unstubAllGlobals();
      setup(meWith('customer.view'), consents(effective));
      expect((await screen.findAllByText(badge, { selector: 'span' })).length).toBeGreaterThan(0);
      expect(screen.queryByRole('button', { name: /^Ghi nhận/ })).toBeNull();
    },
  );

  it('shows who, when and which version, and the history rows', async () => {
    setup(meWith('customer.view'), consents(entry('granted')));
    expect((await screen.findAllByText(/Lễ Tân A · 05\/10\/2026 · phiên bản v1/)).length).toBe(2);
    expect(screen.getByRole('heading', { name: 'Lịch sử' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sửa|Xóa/ })).toBeNull();
  });

  it.each([
    ['withdrawn', 'Ghi nhận đồng ý', 'granted'],
    ['granted', 'Ghi nhận rút đồng ý', 'withdrawn'],
  ] as const)(
    'from %s, "%s" posts status %s at the first branch of the user',
    async (from, button, sent) => {
      const calls = setup(meWith('customer.view', 'customer.clinical.note'), consents(entry(from)));
      await userEvent.click(await screen.findByRole('button', { name: button }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog.textContent).toContain(sent === 'granted' ? 'phiên bản v2' : 'phiên bản v1');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
      await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
      const post = calls.find((c) => c.method === 'POST');
      expect(post?.path).toBe(`/customers/${ID}/consents`);
      expect(post?.body).toEqual({ status: sent, branchId: FIRST });
    },
  );

  it('posts the branch picked in the dialog', async () => {
    const calls = setup(meWith('customer.view', 'customer.clinical.note'), consents(null));
    await userEvent.click(await screen.findByRole('button', { name: 'Ghi nhận đồng ý' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.selectOptions(within(dialog).getByRole('combobox'), BRANCH);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      status: 'granted',
      branchId: BRANCH,
    });
  });

  it.each([
    [true, 'Cài đặt'],
    [false, null],
  ])('text version null: sentence, no button, settings link %s', async (settings, link) => {
    const perms = [
      'customer.view',
      'customer.clinical.note',
      ...(settings ? ['tenant.settings'] : []),
    ];
    setup(meWith(...perms), consents(null, { currentTextVersion: null }));
    expect(await screen.findByText('Spa chưa cài phiên bản văn bản đồng ý.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Ghi nhận/ })).toBeNull();
    const anchor = screen.queryByRole('link', { name: 'Cài đặt' });
    if (link === null) expect(anchor).toBeNull();
    else expect(anchor?.getAttribute('href')).toBe('/cai-dat/du-lieu-khach');
  });

  it('409 CONSENT_UNCHANGED: own sentence and the consents are read again', async () => {
    const calls = setup(meWith('customer.view', 'customer.clinical.note'), consents(null), () =>
      problem(409, 'CONSENT_UNCHANGED'),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Ghi nhận đồng ý' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('Trạng thái đồng ý không đổi.')).toBeTruthy();
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'GET' && c.path.endsWith('/consents')).length).toBe(
        2,
      ),
    );
  });

  it('403 says the permission sentence', async () => {
    setup(meWith('customer.view', 'customer.clinical.note'), consents(null), () =>
      problem(403, 'FORBIDDEN'),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Ghi nhận đồng ý' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    expect(
      await screen.findByText('Bạn không có quyền ghi nhận đồng ý cho khách này.'),
    ).toBeTruthy();
  });

  it('after a successful record, no clinical key is left in the cache', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['customers', 'clinical', ID, 'profile'], { secret: true });
    client.setQueryData(['customers', 'clinical', ID], { secret: true });
    const calls = setup(
      meWith('customer.view', 'customer.clinical.note'),
      consents(null),
      undefined,
      client,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Ghi nhận đồng ý' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: ['customers', 'clinical'] })).toHaveLength(
        0,
      ),
    );
  });

  it('granted with no configured text version: withdraw works, grant stays hidden, notice stays', async () => {
    const calls = setup(
      meWith('customer.view', 'customer.clinical.note'),
      consents(entry('granted'), { currentTextVersion: null }),
    );
    expect(await screen.findByText('Spa chưa cài phiên bản văn bản đồng ý.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ghi nhận đồng ý' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Ghi nhận rút đồng ý' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('phiên bản v1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      status: 'withdrawn',
      branchId: FIRST,
    });
  });

  it('the action is frozen when the dialog opens: a refetch to granted still sends granted', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let current: unknown = consents(null);
    const calls = mockApi((c) => {
      if (c.path === '/me') return json(meWith('customer.view', 'customer.clinical.note'));
      if (c.path === `/customers/${ID}/consents`) {
        return c.method === 'POST' ? problem(409, 'CONSENT_UNCHANGED') : json(current);
      }
      return undefined;
    });
    renderScreen(<ConsentTab customerId={ID} />, client);
    await userEvent.click(await screen.findByRole('button', { name: 'Ghi nhận đồng ý' }));
    const dialog = await screen.findByRole('dialog');
    current = consents(entry('granted'));
    await client.refetchQueries({ queryKey: ['customers', 'consents', ID] });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      status: 'granted',
      branchId: FIRST,
    });
  });
});
