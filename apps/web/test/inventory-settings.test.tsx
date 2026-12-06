// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/cai-dat/page';
import type { operations } from '../lib/api/schema';
import { useAuthSession } from '../lib/auth/auth-provider';
import { ME_QUERY_KEY, type Me } from '../lib/auth/use-me';
import { buildInventorySettingsBody } from '../lib/inventory/settings-form';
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

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/cai-dat' }));

type Settings = operations['getInventorySettings']['responses'][200]['content']['application/json'];
type Body = operations['putInventorySettings']['requestBody']['content']['application/json'];
type MinPage = operations['listMinLevels']['responses'][200]['content']['application/json'];
type Alerts = operations['listInventoryAlerts']['responses'][200]['content']['application/json'];
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const BRANCH = { ...ALL, all: false, branchIds: [uid(2)] };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const reader: Me = { ...owner, isOwner: false, permissions: { 'inventory.view': ALL } };
const initial: Settings = {
  autoDeductEnabled: false,
  autoDeductEnabledAt: null,
  expiryAlertDays: 30,
  requireSecondApprover: false,
  version: 0,
};
const warehouse = {
  id: uid(40),
  branchId: uid(2),
  name: 'Kho Q1',
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const alerts: Alerts = {
  items: [],
  nextCursor: null,
  counts: { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 },
};

function setup(
  options: {
    me?: () => Me;
    get?: (call: Call) => Response | Promise<Response>;
    put?: (call: Call) => Response | Promise<Response>;
    availability?: () => Response;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me?.() ?? owner);
    if (call.path === '/inventory/warehouses') {
      if (new URLSearchParams(call.search).get('limit') === '1' && options.availability)
        return options.availability();
      return json({ items: [warehouse], nextCursor: null });
    }
    if (call.path === '/inventory/settings')
      return call.method === 'GET'
        ? (options.get?.(call) ?? json(initial))
        : (options.put?.(call) ?? json({ ...initial, ...call.body, version: 1 }));
    if (call.path === '/inventory/min-levels')
      return json({ items: [], nextCursor: null } satisfies MinPage);
    if (call.path === '/inventory/alerts') return json(alerts);
    if (call.path === '/inventory/products' || call.path === '/inventory/balances')
      return json({ items: [], nextCursor: null });
    return undefined;
  });
}
const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const settingsReads = (calls: Call[]) =>
  calls.filter((call) => call.path === '/inventory/settings' && call.method === 'GET');
const expiry = () =>
  screen.getByLabelText(/(?:số ngày.*cảnh báo|cảnh báo.*hạn)/i) as HTMLInputElement;
const autoDeduct = () => screen.getByRole('checkbox', { name: /tự động trừ/i }) as HTMLInputElement;
const secondApprover = () =>
  screen.getByRole('checkbox', {
    name: /(?:người duyệt thứ hai|người thứ hai|hai người duyệt)/i,
  }) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: /^Lưu (?:cấu hình|cài đặt)$/i });
async function loaded() {
  await waitFor(() => expect(expiry().value).toBe('30'));
}
function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}
function SwitchIdentity() {
  const session = useAuthSession();
  return (
    <button onClick={() => session.establish('replacement-settings-session')}>Đổi phiên</button>
  );
}

beforeEach(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('settings body integration contract', () => {
  it.each([7, 180])('submits only the four allowed fields at the %s-day boundary', (days) => {
    expect(
      buildInventorySettingsBody({
        autoDeductEnabled: true,
        expiryAlertDays: String(days),
        requireSecondApprover: true,
        expectedVersion: 0,
      }),
    ).toStrictEqual({
      ok: true,
      body: {
        autoDeductEnabled: true,
        expiryAlertDays: days,
        requireSecondApprover: true,
        expectedVersion: 0,
      },
    });
  });
  it.each(['6', '181', '7.5', '', '   '])('rejects invalid expiry %j', (expiryAlertDays) => {
    expect(
      buildInventorySettingsBody({
        autoDeductEnabled: false,
        expiryAlertDays,
        requireSecondApprover: false,
        expectedVersion: 0,
      }),
    ).toEqual({ ok: false, errors: { expiryAlertDays: 'expiryDays' } });
  });
});

describe('inventory settings on the real settings page', () => {
  it('loads off/30/off/version zero and renders exactly one frame, main and heading', async () => {
    const calls = setup();
    renderScreen(<Page />);
    await loaded();
    expect(autoDeduct().checked).toBe(false);
    expect(secondApprover().checked).toBe(false);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getAllByRole('navigation', { name: /kho/i })).toHaveLength(1);
    expect(settingsReads(calls).length).toBeGreaterThan(0);
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ['view all', reader],
    [
      'manage branch',
      {
        ...owner,
        isOwner: false,
        permissions: { 'inventory.view': ALL, 'inventory.manage': BRANCH },
      },
    ],
    [
      'custom reader',
      {
        ...reader,
        memberships: [
          { branch: null, role: { id: uid(31), name: 'Đọc tùy chỉnh', systemKey: null } },
        ],
      },
    ],
  ] satisfies [string, Me][])('keeps tenant settings read-only for %s', async (_name, me) => {
    const calls = setup({ me: () => me });
    renderScreen(<Page />);
    await loaded();
    for (const input of [expiry(), autoDeduct(), secondApprover()])
      expect(input.disabled || input.readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: /^Lưu (?:cấu hình|cài đặt)$/i })).toBeNull();
    expect(writes(calls)).toEqual([]);
  });

  it('allows a custom manage-all role without using owner membership as authorization', async () => {
    setup({
      me: () => ({
        ...owner,
        isOwner: false,
        memberships: [
          { branch: null, role: { id: uid(32), name: 'Quản kho tùy chỉnh', systemKey: null } },
        ],
      }),
    });
    renderScreen(<Page />);
    await loaded();
    expect(expiry().disabled).toBe(false);
    expect(autoDeduct().disabled).toBe(false);
    expect(save()).toBeTruthy();
  });

  it('blocks a stale open form after current Me revokes manage-all before submit', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let me = owner;
    const calls = setup({ me: () => me });
    renderScreen(<Page />, client);
    await loaded();
    fireEvent.change(expiry(), { target: { value: '7' } });
    const staleSave = save();
    me = reader;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
    await waitFor(() => expect(expiry().disabled || expiry().readOnly).toBe(true));
    fireEvent.click(staleSave);
    expect(writes(calls)).toEqual([]);
    expect(client.getQueryData<Me>(ME_QUERY_KEY)?.permissions['inventory.manage']).toBeUndefined();
  });

  it('announces an initial GET error, offers explicit retry, and never guesses defaults or enables save', async () => {
    let failed = true;
    const calls = setup({
      get: () => (failed ? problem(503, 'SERVICE_UNAVAILABLE') : json(initial)),
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    const alert = await screen.findByRole('alert');
    expect(screen.queryByLabelText(/số ngày.*cảnh báo/i)).toBeNull();
    const button = screen.queryByRole('button', { name: /^Lưu (?:cấu hình|cài đặt)$/i });
    expect(
      button === null ||
        (button as HTMLButtonElement).disabled ||
        button.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    expect(settingsReads(calls)).toHaveLength(1);
    expect(writes(calls)).toEqual([]);
    failed = false;
    await user.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    await loaded();
    expect(settingsReads(calls)).toHaveLength(2);
  });

  it('uses fresh responses for duplicate StrictMode GETs while settings are pending', async () => {
    const pending = barrier();
    const calls = setup({
      get: async () => {
        await pending.ready;
        return json(initial);
      },
    });
    renderScreen(
      <StrictMode>
        <Page />
      </StrictMode>,
    );
    await waitFor(() => expect(settingsReads(calls).length).toBeGreaterThan(0));
    expect(screen.queryByLabelText(/số ngày.*cảnh báo/i)).toBeNull();
    expect(writes(calls)).toEqual([]);
    await act(async () => pending.release());
    await loaded();
  });

  it.each([7, 180])('PUTs exactly three settings and expectedVersion at %s days', async (days) => {
    let stored = initial;
    const calls = setup({
      get: () => json(stored),
      put: () => {
        stored = {
          ...initial,
          autoDeductEnabled: true,
          autoDeductEnabledAt: '2026-12-02T02:00:00.000Z',
          expiryAlertDays: days,
          requireSecondApprover: true,
          version: 1,
        };
        return json(stored);
      },
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    await loaded();
    await user.click(autoDeduct());
    await user.click(secondApprover());
    fireEvent.change(expiry(), { target: { value: String(days) } });
    await user.click(save());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toEqual({
      method: 'PUT',
      path: '/inventory/settings',
      search: '',
      body: {
        autoDeductEnabled: true,
        expiryAlertDays: days,
        requireSecondApprover: true,
        expectedVersion: 0,
      } satisfies Body,
    });
    expect(await screen.findByText('Không trừ bù lịch đã hoàn thành trước mốc này')).toBeTruthy();
    expect(screen.getByText(/09:00/)).toBeTruthy();
  });

  it.each(['6', '181', '7.5', ''])(
    'announces invalid days %j at the field without writing',
    async (value) => {
      const calls = setup();
      renderScreen(<Page />);
      await loaded();
      fireEvent.change(expiry(), { target: { value } });
      fireEvent.click(save());
      await waitFor(() => expect(expiry().getAttribute('aria-invalid')).toBe('true'));
      const describedBy = expiry().getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      const error = describedBy
        ?.split(' ')
        .map((id) => document.getElementById(id))
        .find((element) => element?.textContent);
      expect(error?.textContent).toMatch(/7.*180/);
      expect(
        error?.getAttribute('role') === 'alert' ||
          error?.getAttribute('aria-live') === 'polite' ||
          error?.getAttribute('aria-live') === 'assertive',
      ).toBe(true);
      expect(writes(calls)).toEqual([]);
    },
  );

  it('renders the new server cutoff after re-enabling instead of the browser clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'));
    let stored: Settings = {
      ...initial,
      autoDeductEnabled: true,
      autoDeductEnabledAt: '2026-12-01T01:00:00.000Z',
      version: 3,
    };
    const calls = setup({
      get: () => json(stored),
      put: (call) => {
        stored = {
          ...stored,
          autoDeductEnabled: call.body.autoDeductEnabled === true,
          autoDeductEnabledAt: call.body.autoDeductEnabled ? '2026-12-02T02:00:00.000Z' : null,
          version: stored.version + 1,
        };
        return json(stored);
      },
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    await loaded();
    expect(screen.getByText(/08:00/)).toBeTruthy();
    await user.click(autoDeduct());
    await user.click(save());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText(/08:00/)).toBeNull());
    await user.click(autoDeduct());
    await user.click(save());
    expect(await screen.findByText(/09:00/)).toBeTruthy();
    expect(screen.queryByText(/19:00/)).toBeNull();
    expect(writes(calls)[1]!.body).toEqual({
      autoDeductEnabled: true,
      expiryAlertDays: 30,
      requireSecondApprover: false,
      expectedVersion: 4,
    });
  });

  it('preserves the draft and version on 409 and background refresh, then explicitly reloads', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
    });
    let stored = initial;
    const calls = setup({ get: () => json(stored), put: () => problem(409, 'VERSION_CONFLICT') });
    const user = userEvent.setup();
    renderScreen(<Page />, client);
    await loaded();
    fireEvent.change(expiry(), { target: { value: '7' } });
    await user.click(save());
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Dữ liệu vừa thay đổi ở nơi khác.',
    );
    stored = { ...initial, expiryAlertDays: 180, version: 9 };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory'] });
    });
    expect(expiry().value).toBe('7');
    expect(writes(calls)).toHaveLength(1);
    await user.click(save());
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body).toEqual({
      autoDeductEnabled: false,
      expiryAlertDays: 7,
      requireSecondApprover: false,
      expectedVersion: 0,
    });
    await user.click(screen.getByRole('button', { name: /tải lại/i }));
    await waitFor(() => expect(expiry().value).toBe('180'));
    fireEvent.change(expiry(), { target: { value: '7' } });
    await user.click(save());
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(writes(calls)[2]!.body.expectedVersion).toBe(9);
  });

  it('locks pending inputs and double submit and disables automatic mutation retries', async () => {
    const pending = barrier();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
    });
    const calls = setup({
      put: async () => {
        await pending.ready;
        return problem(503, 'SERVICE_UNAVAILABLE');
      },
    });
    renderScreen(<Page />, client);
    await loaded();
    fireEvent.change(expiry(), { target: { value: '7' } });
    const submit = save();
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(expiry().disabled || expiry().readOnly).toBe(true);
    expect(autoDeduct().disabled).toBe(true);
    expect(
      submit.getAttribute('aria-disabled') === 'true' || (submit as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => pending.release());
    await screen.findByRole('alert');
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory'] });
    });
    expect(writes(calls)).toHaveLength(1);
    expect(expiry().value).toBe('7');
  });

  it.each([403, 404])(
    'handles current %s without replay and refreshes real access only on 403',
    async (status) => {
      let me = owner;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const calls = setup({
        me: () => me,
        put: () => problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND'),
      });
      const user = userEvent.setup();
      renderScreen(<Page />, client);
      await loaded();
      const beforeMe = calls.filter((call) => call.path === '/me').length;
      const beforeGate = calls.filter(
        (call) =>
          call.path === '/inventory/warehouses' &&
          new URLSearchParams(call.search).get('limit') === '1',
      ).length;
      fireEvent.change(expiry(), { target: { value: '7' } });
      if (status === 403) me = reader;
      await user.click(save());
      expect((await screen.findByRole('alert')).textContent).toContain(
        status === 403 ? 'Bạn không có quyền thực hiện thao tác này.' : 'Không tìm thấy dữ liệu.',
      );
      if (status === 403) {
        await waitFor(() =>
          expect(calls.filter((call) => call.path === '/me').length).toBeGreaterThan(beforeMe),
        );
        await waitFor(() =>
          expect(
            calls.filter(
              (call) =>
                call.path === '/inventory/warehouses' &&
                new URLSearchParams(call.search).get('limit') === '1',
            ).length,
          ).toBeGreaterThan(beforeGate),
        );
        expect(
          client.getQueryData<Me>(ME_QUERY_KEY)?.permissions['inventory.manage'],
        ).toBeUndefined();
      }
      expect(writes(calls)).toHaveLength(1);
    },
  );

  it.each(['success', 'error', '403'] as const)(
    'ignores an old-identity settings %s and clears the old draft',
    async (result) => {
      const pending = barrier();
      let changed = false;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const calls = setup({
        get: () => json(changed ? { ...initial, expiryAlertDays: 180, version: 8 } : initial),
        put: async () => {
          await pending.ready;
          return result === 'success'
            ? json({ ...initial, expiryAlertDays: 81, version: 99 })
            : problem(
                result === '403' ? 403 : 503,
                result === '403' ? 'PERMISSION_DENIED' : 'SERVICE_UNAVAILABLE',
              );
        },
      });
      const user = userEvent.setup();
      renderScreen(
        <>
          <SwitchIdentity />
          <Page />
        </>,
        client,
      );
      await loaded();
      fireEvent.change(expiry(), { target: { value: '7' } });
      await user.click(save());
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      changed = true;
      await user.click(screen.getByRole('button', { name: 'Đổi phiên' }));
      await waitFor(() => expect(expiry().value).toBe('180'));
      fireEvent.change(expiry(), { target: { value: '90' } });
      const meReads = calls.filter((call) => call.path === '/me').length;
      await act(async () => pending.release());
      expect(expiry().value).toBe('90');
      expect(screen.queryByText(/Đã lưu (?:cấu hình|cài đặt)/i)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(calls.filter((call) => call.path === '/me')).toHaveLength(meReads);
      expect(JSON.stringify(client.getQueriesData({ queryKey: ['inventory'] }))).not.toContain(
        '"expiryAlertDays":81',
      );
      expect(writes(calls)).toHaveLength(1);
    },
  );

  it('cancels an obsolete settings GET and never refills the new identity cache', async () => {
    const pending = barrier();
    let changed = false;
    const calls = setup({
      get: async () => {
        if (!changed) {
          await pending.ready;
          return json({ ...initial, expiryAlertDays: 81 });
        }
        return json({ ...initial, expiryAlertDays: 180 });
      },
    });
    const fetch = globalThis.fetch;
    const requests: Request[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return fetch(request);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(
      <>
        <SwitchIdentity />
        <Page />
      </>,
      client,
    );
    await waitFor(() => expect(settingsReads(calls).length).toBeGreaterThan(0));
    changed = true;
    fireEvent.click(screen.getByRole('button', { name: 'Đổi phiên' }));
    await waitFor(() => expect(expiry().value).toBe('180'));
    expect(
      requests.find((request) => new URL(request.url).pathname === '/api/inventory/settings')
        ?.signal.aborted,
    ).toBe(true);
    await act(async () => pending.release());
    expect(expiry().value).toBe('180');
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['inventory'] }))).not.toContain(
      '"expiryAlertDays":81',
    );
  });

  it('refreshes cached stock, alerts and legacy approval settings after save without invalidating appointments', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let stored = initial;
    const calls = setup({
      get: () => json(stored),
      put: () => {
        stored = { ...initial, expiryAlertDays: 7, requireSecondApprover: true, version: 1 };
        return json(stored);
      },
    });
    renderScreen(<Page />, client);
    await loaded();
    client.setQueryData(['appointments', 'unchanged'], { marker: 'keep' });
    // Prime the exact compatibility key consumed by existing purchase-order clients.
    client.setQueryData(['inventory', 'approval-settings', 1], initial);
    client.setQueryData(['inventory', 'stock', 1], { items: [] });
    client.setQueryData(['inventory', 'alerts', 1], alerts);
    fireEvent.change(expiry(), { target: { value: '7' } });
    await userEvent.click(secondApprover());
    await userEvent.click(save());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await waitFor(() => {
      const legacy = client.getQueryState<Settings>(['inventory', 'approval-settings', 1]);
      expect(legacy?.isInvalidated || legacy?.data?.requireSecondApprover).toBe(true);
    });
    expect(client.getQueryState(['inventory', 'stock', 1])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['inventory', 'alerts', 1])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['appointments', 'unchanged'])?.isInvalidated).toBe(false);
    expect(client.getQueryData(['appointments', 'unchanged'])).toEqual({ marker: 'keep' });
  });
});
