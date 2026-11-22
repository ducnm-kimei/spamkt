// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ShiftsSettingsPage } from '../components/settings/shifts/shifts-settings-page';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const scope = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'shift.manage': { ...scope, all: true } },
};
const manager = { ...managerMe, permissions: { 'shift.manage': scope } };
const listPath = (branch = uid(2)) => `/branches/${branch}/shift-templates`;
const morning = {
  id: uid(40),
  branchId: uid(2),
  name: 'Ca sáng',
  segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
  version: 3,
  status: 'active' as const,
};
const old = { ...morning, id: uid(41), name: 'Ca cũ', status: 'archived' as const };

function setup({
  me = owner as typeof owner | typeof manager,
  items = [morning, old] as (typeof morning | typeof old)[],
  suggestable = false,
  onRequest,
}: {
  me?: typeof owner | typeof manager;
  items?: (typeof morning | typeof old)[];
  suggestable?: boolean;
  onRequest?: (call: Call) => Response | undefined;
} = {}) {
  const calls = mockApi((call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa',
        slug: 's',
        logoUrl: null,
        defaultHostname: 'x',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    const custom = onRequest?.(call);
    if (custom) return custom;
    if (call.method === 'GET' && /^\/branches\/[^/]+\/shift-templates$/.test(call.path))
      return json({ items, suggestable });
    return undefined;
  });
  renderScreen(<ShiftsSettingsPage />);
  return calls;
}
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET' && c.path !== '/me');
const gets = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && c.path === listPath());

describe('shift templates settings', () => {
  it('splits active and archived templates', async () => {
    setup();
    const active = within(await screen.findByRole('region', { name: 'Đang dùng' }));
    expect(active.getByText('Ca sáng')).toBeTruthy();
    const archived = within(screen.getByRole('region', { name: 'Đã lưu trữ' }));
    expect(archived.getByText('Ca cũ')).toBeTruthy();
  });

  it('seeds suggestions exactly once', async () => {
    const calls = setup({ items: [], suggestable: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Tạo mẫu gợi ý' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: `${listPath()}/suggested`,
    });
  });

  it('creates a template and shows the opening-hours warning', async () => {
    const calls = setup({
      onRequest: (call) =>
        call.method === 'POST'
          ? json(
              {
                ...morning,
                version: 1,
                warnings: [{ code: 'OUTSIDE_OPENING_HOURS', position: 2 }],
              },
              201,
            )
          : undefined,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Thêm mẫu ca' }));
    fireEvent.change(screen.getByLabelText('Tên mẫu'), { target: { value: ' Ca mới ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mẫu' }));
    await screen.findByText(/Đoạn 2 nằm ngoài giờ mở cửa/);
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: listPath(),
      body: { name: 'Ca mới', segments: [{ startsLocal: '08:00', endsLocal: '12:00' }] },
    });
  });

  it('edits with the read version and keeps the draft on a conflict', async () => {
    const calls = setup({
      onRequest: (call) => (call.method === 'PUT' ? problem(409, 'VERSION_CONFLICT') : undefined),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa Ca sáng' }));
    fireEvent.change(screen.getByLabelText('Tên mẫu'), { target: { value: 'Ca sáng 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mẫu' }));
    await screen.findByText(/vừa được người khác sửa/);
    expect((screen.getByLabelText('Tên mẫu') as HTMLInputElement).value).toBe('Ca sáng 2');
    expect(writes(calls)[0]).toMatchObject({
      method: 'PUT',
      path: `${listPath()}/${morning.id}`,
      body: { version: 3, status: 'active', name: 'Ca sáng 2' },
    });
    await waitFor(() => expect(gets(calls).length).toBeGreaterThanOrEqual(2));
  });

  it('resends the refreshed version after a conflict, keeping the draft', async () => {
    let conflicted = false;
    const calls = setup({
      onRequest: (call) => {
        if (call.method === 'PUT') {
          if (!conflicted) {
            conflicted = true;
            return problem(409, 'VERSION_CONFLICT');
          }
          return json({ ...morning, version: 5 });
        }
        if (conflicted && call.method === 'GET' && call.path === listPath())
          return json({ items: [{ ...morning, version: 4 }, old], suggestable: false });
        return undefined;
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa Ca sáng' }));
    fireEvent.change(screen.getByLabelText('Tên mẫu'), { target: { value: 'Ca sáng 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mẫu' }));
    await screen.findByText(/vừa được người khác sửa/);
    await waitFor(() => expect(gets(calls).length).toBeGreaterThanOrEqual(2));
    expect((screen.getByLabelText('Tên mẫu') as HTMLInputElement).value).toBe('Ca sáng 2');
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mẫu' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body).toMatchObject({ version: 4, name: 'Ca sáng 2' });
  });

  it('resends the refreshed version when archiving after a conflict', async () => {
    let conflicted = false;
    const calls = setup({
      onRequest: (call) => {
        if (call.method === 'PUT') {
          if (!conflicted) {
            conflicted = true;
            return problem(409, 'VERSION_CONFLICT');
          }
          return json({ ...morning, version: 5, status: 'archived' });
        }
        if (conflicted && call.method === 'GET' && call.path === listPath())
          return json({ items: [{ ...morning, version: 4 }, old], suggestable: false });
        return undefined;
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Lưu trữ Ca sáng' }));
    const confirm = () =>
      fireEvent.click(
        within(screen.getByRole('dialog', { name: 'Lưu trữ mẫu ca?' })).getByRole('button', {
          name: 'Lưu trữ',
        }),
      );
    confirm();
    await screen.findByText(/vừa được người khác sửa/);
    await waitFor(() => expect(gets(calls).length).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 50));
    confirm();
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body).toMatchObject({ version: 4, status: 'archived' });
  });

  it('shows a name-taken error beside the name and keeps the dialog open', async () => {
    setup({
      onRequest: (call) =>
        call.method === 'POST' ? problem(409, 'TEMPLATE_NAME_TAKEN') : undefined,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Thêm mẫu ca' }));
    fireEvent.change(screen.getByLabelText('Tên mẫu'), { target: { value: 'Ca sáng' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mẫu' }));
    await screen.findByText('Tên mẫu này đã có.');
    expect(screen.getByLabelText('Tên mẫu').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('dialog', { name: 'Thêm mẫu ca' })).toBeTruthy();
  });

  it('archives after confirmation and restores an archived template', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Lưu trữ Ca sáng' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Lưu trữ mẫu ca?' })).getByRole('button', {
        name: 'Lưu trữ',
      }),
    );
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toMatchObject({ status: 'archived', version: 3 });
    fireEvent.click(screen.getByRole('button', { name: 'Khôi phục Ca cũ' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]).toMatchObject({
      method: 'PUT',
      path: `${listPath()}/${old.id}`,
      body: { status: 'active' },
    });
    expect(screen.queryByRole('button', { name: 'Sửa Ca cũ' })).toBeNull();
  });

  it('shows TEMPLATE_ARCHIVED when a restore is refused', async () => {
    setup({
      onRequest: (call) => (call.method === 'PUT' ? problem(422, 'TEMPLATE_ARCHIVED') : undefined),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Khôi phục Ca cũ' }));
    await screen.findByText(/hãy khôi phục trước khi sửa/);
  });

  it('forbids users without shift.manage', async () => {
    setup({ me: { ...manager, permissions: {} } as never });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Đang dùng' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Thêm mẫu ca' })).toBeNull();
  });

  it('lists only covered branches and loads the chosen one', async () => {
    const calls = setup();
    const select = (await screen.findByLabelText('Cơ sở')) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual(['Cơ sở Q1', 'Cơ sở Q3']);
    fireEvent.change(select, { target: { value: uid(3) } });
    await waitFor(() => expect(calls.some((c) => c.path === listPath(uid(3)))).toBe(true));
  });

  it('manager sees only own branch', async () => {
    setup({ me: manager });
    const select = (await screen.findByLabelText('Cơ sở')) as HTMLSelectElement;
    expect([...select.options]).toHaveLength(1);
  });
});
