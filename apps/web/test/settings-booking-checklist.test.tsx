// @vitest-environment jsdom
import type { BookingSetupChecklist } from '@spamkt/shared';
import { QueryClient, useMutation } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import { SetupChecklist } from '../components/settings/booking/setup-checklist';
import type { Me } from '../lib/auth/use-me';
import { json, mockApi, ownerMe, polyfillDialog, renderScreen, uid } from './helpers/api-harness';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
beforeEach(() => {
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});
const none = { all: false, branchIds: [], assigned: false, own: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { id: uid(30), name: 'Chủ sở hữu', systemKey: 'owner' } }],
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...none, all: true } },
};
const path = (branchId = uid(2)) => `/branches/${branchId}/booking-settings/checklist`;
const title = 'Còn thiếu để nhận lịch';
const affected = [
  { id: uid(11), name: 'Chăm sóc da' },
  { id: uid(12), name: 'Tư vấn da' },
];
const items: BookingSetupChecklist['items'] = [
  { code: 'no_opening_hours', resourceKind: null, services: [] },
  { code: 'no_service', resourceKind: null, services: [] },
  { code: 'no_resource', resourceKind: 'bed', services: affected },
  { code: 'no_doctor', resourceKind: null, services: affected },
  { code: 'no_performer', resourceKind: null, services: affected },
  { code: 'no_shift', resourceKind: null, services: affected },
];
const scopeNote =
  'Danh sách này chỉ cho biết cơ sở đã thiết lập đủ hay chưa, chưa tính ngày nghỉ phép và thời gian đặt trước tối thiểu. Giờ khách đặt được thực tế có thể ít hơn.';
const messages = [
  'Chưa có giờ mở cửa.',
  'Cơ sở chưa bật dịch vụ nào.',
  'Chưa có giường đang dùng.',
  'Chưa có bác sỹ đủ kỹ năng.',
  'Chưa có người đủ kỹ năng.',
  'Chưa xếp ca cho người làm được dịch vụ trong thời gian khách được đặt.',
];
const links = [
  ['Đặt giờ mở cửa', '#booking-setup-hours'],
  ['Bật dịch vụ', '#booking-setup-services'],
  ['Thêm phòng/giường/máy', '#booking-setup-resources'],
  ['Gán bác sỹ và kỹ năng', '#booking-setup-skills'],
  ['Gán kỹ năng', '#booking-setup-skills'],
  ['Xếp ca', `/lich-lam-viec?branch=${uid(2)}`],
] as const;

describe('booking setup checklist', () => {
  it('stays hidden while pending and after an empty response completes', async () => {
    let finish!: (response: Response) => void;
    const calls = mockApi(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<SetupChecklist branchId={uid(2)} me={owner} />, client);
    expect(screen.queryByRole('heading', { name: title })).toBeNull();
    await waitFor(() => expect(calls).toHaveLength(1));
    finish(json({ branchId: uid(2), items: [] }));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByRole('heading', { name: title })).toBeNull();
    expect(screen.queryByText(scopeNote)).toBeNull();
  });

  it('shows the scope note once per checklist without changing the gaps', async () => {
    mockApi(() => json({ branchId: uid(2), items: [items[0]] }));
    renderScreen(<SetupChecklist branchId={uid(2)} me={owner} />);
    expect(await screen.findByText(messages[0]!)).toBeTruthy();
    expect(screen.getAllByText(scopeNote)).toHaveLength(1);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it.each([
    { ...none, all: true },
    { ...none, branchIds: [uid(2)] },
  ])('shows every gap and its repair link with covered shift access: %j', async (scope) => {
    mockApi(() => json({ branchId: uid(2), items }));
    const me = { ...owner, permissions: { ...owner.permissions, 'shift.view': scope } };
    renderScreen(<SetupChecklist branchId={uid(2)} me={me} />);
    expect(await screen.findByRole('heading', { level: 2, name: title })).toBeTruthy();
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(6);
    expect(screen.getByText(scopeNote)).toBeTruthy();
    expect(within(list).queryByText(scopeNote)).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(6);
    messages.forEach((message) => expect(within(list).getByText(message)).toBeTruthy());
    links.forEach(([name, href]) =>
      expect(within(list).getByRole('link', { name }).getAttribute('href')).toBe(href),
    );
    expect(within(list).getAllByText('Dịch vụ bị ảnh hưởng: Chăm sóc da, Tư vấn da')).toHaveLength(
      4,
    );
  });

  it.each([undefined, { ...none, branchIds: [uid(3)] }, { ...none, own: true, assigned: true }])(
    'asks a schedule manager for help without shift access to this branch: %j',
    async (scope) => {
      mockApi(() => json({ branchId: uid(2), items: items.slice(-1) }));
      const me: Me = { ...owner, permissions: scope ? { 'shift.view': scope } : {} };
      renderScreen(<SetupChecklist branchId={uid(2)} me={me} />);
      expect(await screen.findByText('Nhờ người quản lý lịch làm việc xếp ca.')).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Xếp ca' })).toBeNull();
    },
  );

  it.each([500, 404])('shows a quiet error and retries a failed GET %i', async (status) => {
    let failed = true;
    const calls = mockApi(() =>
      failed ? json({}, status) : json({ branchId: uid(2), items: [items[0]] }),
    );
    renderScreen(<SetupChecklist branchId={uid(2)} me={owner} />);
    expect(await screen.findByText('Không tải được danh sách còn thiếu.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    failed = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tải mục còn thiếu' }));
    expect(await screen.findByText(messages[0]!)).toBeTruthy();
    expect(calls.filter((call) => call.path === path() && call.method === 'GET')).toHaveLength(2);
  });

  it('loads the newly selected branch and provides focusable repair destinations', async () => {
    const calls = mockApi((call) => {
      if (call.path === '/me') return json(owner);
      if (call.path === path()) return json({ branchId: uid(2), items: [items[0]] });
      if (call.path === path(uid(3))) return json({ branchId: uid(3), items: [items[1]] });
      return undefined;
    });
    renderScreen(<BookingSettingsPage />);
    const checklist = (await screen.findByRole('heading', { name: title })).closest<HTMLElement>(
      '[data-slot="card"]',
    )!;
    expect(await within(checklist).findByText(messages[0]!)).toBeTruthy();
    for (const id of ['services', 'resources', 'hours', 'skills']) {
      expect(document.getElementById(`booking-setup-${id}`)?.getAttribute('tabindex')).toBe('-1');
    }
    fireEvent.change(screen.getByRole('combobox', { name: 'Cơ sở đang cấu hình' }), {
      target: { value: uid(3) },
    });
    const updatedChecklist = (
      await screen.findByRole('heading', { name: title })
    ).closest<HTMLElement>('[data-slot="card"]')!;
    expect(await within(updatedChecklist).findByText(messages[1]!)).toBeTruthy();
    expect(screen.queryByText(messages[0]!)).toBeNull();
    expect(calls.some((call) => call.path === path(uid(3)) && call.method === 'GET')).toBe(true);
  });

  it('refetches after an unrelated successful mutation and hides the completed checklist', async () => {
    let complete = false;
    function MutationControl() {
      const mutation = useMutation({
        mutationFn: async () => {
          complete = true;
        },
      });
      return <button onClick={() => mutation.mutate()}>Complete setup</button>;
    }
    const calls = mockApi(() => json({ branchId: uid(2), items: complete ? [] : [items[0]] }));
    renderScreen(
      <>
        <SetupChecklist branchId={uid(2)} me={owner} />
        <MutationControl />
      </>,
    );
    expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Complete setup' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: title })).toBeNull());
    expect(calls.filter((call) => call.path === path() && call.method === 'GET')).toHaveLength(2);
  });

  it('keeps known gaps visible when a refetch fails', async () => {
    let requests = 0;
    function MutationControl() {
      const mutation = useMutation({ mutationFn: async () => undefined });
      return <button onClick={() => mutation.mutate()}>Refresh checklist</button>;
    }
    const calls = mockApi(() => {
      requests += 1;
      return requests === 1 ? json({ branchId: uid(2), items: [items[0]] }) : json({}, 500);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(
      <>
        <SetupChecklist branchId={uid(2)} me={owner} />
        <MutationControl />
      </>,
      client,
    );
    expect(await screen.findByText(messages[0]!)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh checklist' }));
    await waitFor(() =>
      expect(calls.filter((call) => call.path === path() && call.method === 'GET')).toHaveLength(2),
    );
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getByText(messages[0]!)).toBeTruthy();
    expect(screen.queryByText('Không tải được danh sách còn thiếu.')).toBeNull();
  });

  it('starts a fresh GET when a mutation succeeds during the initial GET', async () => {
    let finishInitial!: (response: Response) => void;
    let initialFinished!: () => void;
    const initialResponse = new Promise<void>((resolve) => {
      initialFinished = resolve;
    });
    let requests = 0;
    function MutationControl() {
      const mutation = useMutation({ mutationFn: async () => undefined });
      return <button onClick={() => mutation.mutate()}>Complete setup</button>;
    }
    const calls = mockApi(() => {
      requests += 1;
      if (requests === 1) {
        return new Promise<Response>((resolve) => {
          finishInitial = (response) => {
            resolve(response);
            initialFinished();
          };
        });
      }
      return json({ branchId: uid(2), items: [items[1]] });
    });
    renderScreen(
      <>
        <SetupChecklist branchId={uid(2)} me={owner} />
        <MutationControl />
      </>,
    );
    await waitFor(() => expect(calls.filter((call) => call.path === path())).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Complete setup' }));
    await waitFor(() => expect(calls.filter((call) => call.path === path())).toHaveLength(2));
    expect(await screen.findByText(messages[1]!)).toBeTruthy();
    await act(async () => {
      finishInitial(json({ branchId: uid(2), items: [items[0]] }));
      await initialResponse;
    });
    await waitFor(() => expect(screen.getByText(messages[1]!)).toBeTruthy());
    expect(screen.queryByText(messages[0]!)).toBeNull();
  });
});
