// @vitest-environment jsdom
// S8-17b2: the inventory section of the appointment detail. The API is a scripted fetch (no real
// service). The action shows only for consume access on this appointment in service with the plan
// available; the deduction status only for covering readers or the consume-eligible user. No
// request is made without access, and cached answers disappear on revocation. Existing footer
// actions are untouched and focus returns to the action after the dialog closes.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppointmentSheet } from '../components/appointments/appointment-sheet';
import { json, polyfillDialog, problem, renderScreen, uid } from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

const USER = uid(1);
const OTHER = uid(5);
const BRANCH = uid(2);
const OTHER_BRANCH = uid(3);
const APPT = uid(10);
const WH = uid(20);
const P1 = uid(31);

type Scope = { all: boolean; branchIds: string[]; assigned: boolean; own: boolean };
const none: Scope = { all: false, branchIds: [], assigned: false, own: false };
const assigned: Scope = { ...none, assigned: true };
const branch = (id: string): Scope => ({ ...none, branchIds: [id] });
const all: Scope = { ...none, all: true };

const meWith = (permissions: Record<string, Scope>) => ({
  user: { id: USER, fullName: 'KTV Lan', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: BRANCH, name: 'Q1' }],
  permissions,
});

type SheetCase = {
  name: string;
  permissions: Record<string, Scope>;
  appointment: ReturnType<typeof detail>;
};
const detail = (over: Record<string, unknown> = {}) => ({
  id: APPT,
  branchId: BRANCH,
  serviceId: uid(40),
  serviceName: 'Peel da',
  status: 'in_progress',
  version: 3,
  startsAt: '2026-11-15T07:30:00Z',
  endsAt: '2026-11-15T08:15:00Z',
  blockedUntil: '2026-11-15T08:30:00Z',
  customer: { id: null, name: null },
  contactName: null,
  contactPhoneE164: null,
  source: 'staff',
  customerNotNotified: false,
  customerNote: null,
  internalNote: null,
  performerName: 'KTV Lan',
  performerUserId: USER,
  resourceId: null,
  allowedActions: [],
  history: [],
  reminders: [],
  ...over,
});

const OPTIONS = {
  appointmentId: APPT,
  branchId: BRANCH,
  serviceId: uid(40),
  status: 'in_progress',
  restrictedToNorm: true,
  norm: [
    {
      productId: P1,
      productCode: 'SER',
      productName: 'Serum A',
      baseUnit: 'ml',
      productStatus: 'active',
      quantity: '2',
      units: ['ml'],
    },
  ],
  warehouses: [{ id: WH, name: 'Kho Q1', isDefault: true }],
  lots: [],
};

interface Call {
  method: string;
  path: string;
  key: string | null;
  body: unknown;
}

type Routes = {
  me: () => object;
  appointment?: object;
  availability?: () => Response;
  deduction?: () => Response;
  options?: () => Response;
  post?: () => Response | Promise<Response>;
};

function stub(routes: Routes) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname.replace('/api', '');
      const text = await request.text();
      calls.push({
        method: request.method,
        path,
        key: request.headers.get('Idempotency-Key'),
        body: text ? JSON.parse(text) : null,
      });
      if (request.method === 'POST' && path === `/inventory/appointments/${APPT}/consumption`)
        return routes.post!();
      if (path === '/me') return json(routes.me());
      if (path === `/appointments/${APPT}`) return json(routes.appointment ?? detail());
      if (path === '/inventory/appointments/availability')
        return (routes.availability ?? (() => json({ enabled: true })))();
      if (path === `/inventory/appointments/${APPT}/deduction`)
        return (routes.deduction ?? (() => json({ appointmentId: APPT, status: 'none' })))();
      if (path === `/inventory/appointments/${APPT}/consumption-options`)
        return (routes.options ?? (() => json(OPTIONS)))();
      throw new Error(`unexpected ${request.method} ${path}`);
    }),
  );
  return calls;
}

const inventoryPaths = (calls: Call[]) =>
  calls.filter((c) => c.path.startsWith('/inventory/')).map((c) => c.path.split('/').pop());

async function renderSheet(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const close = vi.fn();
  renderScreen(<AppointmentSheet id={APPT} onClose={close} />, client);
  const sheet = await screen.findByRole('dialog', { name: 'Peel da' });
  return { sheet, close, client };
}

/** Lets every pending query settle (the section renders nothing until they do). */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('appointment consumption access', () => {
  it.each<SheetCase>([
    {
      name: 'own performer with an assigned consume grant',
      permissions: { 'inventory.consume': assigned },
      appointment: detail(),
    },
    {
      name: 'branch consume grant covering the branch, another performer',
      permissions: { 'inventory.consume': branch(BRANCH) },
      appointment: detail({ performerUserId: OTHER }),
    },
    {
      name: 'all consume grant, unassigned appointment',
      permissions: { 'inventory.consume': all },
      appointment: detail({ performerUserId: null, status: 'completed' }),
    },
    {
      name: 'mixed: reader of another branch plus own assigned consume',
      permissions: { 'inventory.view': branch(OTHER_BRANCH), 'inventory.consume': assigned },
      appointment: detail({ status: 'checked_in' }),
    },
  ])('offers the action to $name', async ({ permissions, appointment }) => {
    const calls = stub({ me: () => meWith(permissions), appointment });
    const { sheet } = await renderSheet();
    expect(await within(sheet).findByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeTruthy();
    expect(await within(sheet).findByText('Chưa trừ kho')).toBeTruthy();
    expect(inventoryPaths(calls).sort()).toEqual(['availability', 'deduction']);
    // The existing footer actions are untouched: the action lives in the body.
    expect(sheet.querySelectorAll('footer button')).toHaveLength(0);
  });

  it.each<SheetCase>([
    {
      name: 'assigned consume on another performer',
      permissions: { 'inventory.consume': assigned },
      appointment: detail({ performerUserId: OTHER }),
    },
    {
      name: 'own performer before service',
      permissions: { 'inventory.consume': assigned },
      appointment: detail({ status: 'confirmed', allowedActions: ['check-in'] }),
    },
    {
      name: 'consume grant on an unrelated branch',
      permissions: { 'inventory.consume': branch(OTHER_BRANCH) },
      appointment: detail({ performerUserId: OTHER }),
    },
    {
      name: 'reader of an unrelated branch',
      permissions: {
        'inventory.view': branch(OTHER_BRANCH),
        'inventory.manage': branch(OTHER_BRANCH),
      },
      appointment: detail(),
    },
    { name: 'no inventory grant', permissions: {}, appointment: detail() },
  ])('shows nothing and asks nothing for $name', async ({ permissions, appointment }) => {
    const calls = stub({ me: () => meWith(permissions), appointment });
    const { sheet } = await renderSheet();
    await settle();
    expect(within(sheet).queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
    expect(within(sheet).queryByText('Trừ kho')).toBeNull();
    expect(inventoryPaths(calls)).toEqual([]);
  });

  it('shows the deduction status to a covering reader without the action or availability', async () => {
    const calls = stub({
      me: () => meWith({ 'inventory.view': branch(BRANCH) }),
      appointment: detail({ performerUserId: OTHER }),
      deduction: () => json({ appointmentId: APPT, status: 'deducted' }),
    });
    const { sheet } = await renderSheet();
    expect(await within(sheet).findByText('Đã trừ kho')).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
    expect(inventoryPaths(calls)).toEqual(['deduction']);
    // No inventory history link or stock amounts.
    expect(sheet.querySelector('a[href^="/kho"]')).toBeNull();
  });

  it('hides everything when the plan feature is disabled', async () => {
    const calls = stub({
      me: () => meWith({ 'inventory.consume': assigned }),
      availability: () => problem(403, 'INVENTORY_DISABLED'),
      deduction: () => problem(403, 'INVENTORY_DISABLED'),
    });
    const { sheet } = await renderSheet();
    await waitFor(() =>
      expect(inventoryPaths(calls).sort()).toEqual(['availability', 'deduction']),
    );
    await settle();
    expect(within(sheet).queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
    expect(within(sheet).queryByText('Trừ kho')).toBeNull();
  });

  it('hides a foreign or uncovered appointment answered with 404', async () => {
    stub({
      me: () => meWith({ 'inventory.view': all }),
      deduction: () => problem(404, 'NOT_FOUND'),
    });
    const { sheet } = await renderSheet();
    await settle();
    expect(within(sheet).queryByText('Trừ kho')).toBeNull();
    expect(within(sheet).queryByText('Chưa trừ kho')).toBeNull();
  });

  it('drops the cached status at once when /me no longer grants access', async () => {
    let permissions: Record<string, Scope> = { 'inventory.view': branch(BRANCH) };
    const calls = stub({ me: () => meWith(permissions) });
    const { sheet, client } = await renderSheet();
    await within(sheet).findByText('Chưa trừ kho');
    permissions = {};
    await act(() => client.invalidateQueries({ queryKey: ['me'] }));
    await waitFor(() => expect(within(sheet).queryByText('Chưa trừ kho')).toBeNull());
    expect(inventoryPaths(calls)).toEqual(['deduction']);
  });
});

describe('appointment consumption dialog in the detail', () => {
  it('reuses the uncertain intent after Cancel and reopening the dialog', async () => {
    let attempt = 0;
    const calls = stub({
      me: () => meWith({ 'inventory.consume': assigned }),
      post: () =>
        ++attempt === 1 ? problem(503, 'SERVICE_UNAVAILABLE') : json({ id: uid(50) }, 201),
    });
    const { sheet } = await renderSheet();
    const action = await within(sheet).findByRole('button', { name: 'Ghi vật tư đã dùng' });
    const fill = async () => {
      const quantity = await screen.findByLabelText('Số lượng (ml)');
      fireEvent.change(quantity, { target: { value: '1.25' } });
      fireEvent.change(screen.getByRole('combobox', { name: 'Lô' }), {
        target: { value: '__none__' },
      });
    };
    fireEvent.click(action);
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Ghi xuất vật tư' }));
    await screen.findByText(/Chưa rõ đã ghi được hay chưa/);
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' })).toBeNull(),
    );
    fireEvent.click(action);
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' })).toBeNull(),
    );
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.key).toBeTruthy();
    expect(posts[1]!.key).toBe(posts[0]!.key);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });

  it.each(['options', 'availability'] as const)(
    'keeps typed lines and the dialog after a failed background %s refetch',
    async (read) => {
      let fail = false;
      stub({
        me: () => meWith({ 'inventory.consume': assigned }),
        // No deduction status to keep the section mounted if availability is incorrectly hidden.
        deduction: () => problem(503, 'SERVICE_UNAVAILABLE'),
        availability: () => (fail ? problem(503, 'SERVICE_UNAVAILABLE') : json({ enabled: true })),
        options: () => (fail ? problem(503, 'SERVICE_UNAVAILABLE') : json(OPTIONS)),
      });
      const { sheet, client } = await renderSheet();
      fireEvent.click(await within(sheet).findByRole('button', { name: 'Ghi vật tư đã dùng' }));
      const quantity = (await screen.findByLabelText('Số lượng (ml)')) as HTMLInputElement;
      fireEvent.change(quantity, { target: { value: '1.25' } });
      fireEvent.change(screen.getByRole('combobox', { name: 'Lô' }), {
        target: { value: '__none__' },
      });
      fail = true;
      const query = {
        queryKey: ['appointment-consumption'],
        predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[3] === read,
      };
      await act(() => client.invalidateQueries(query));
      await waitFor(() =>
        expect(client.getQueryCache().findAll(query)[0]?.state.status).toBe('error'),
      );
      expect(screen.getByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' })).toBeTruthy();
      expect(screen.getByLabelText('Số lượng (ml)')).toBe(quantity);
      expect(quantity.value).toBe('1.25');
      expect((screen.getByRole('combobox', { name: 'Lô' }) as HTMLSelectElement).value).toBe(
        '__none__',
      );
    },
  );

  it('returns focus to the action and keeps the sheet open after Cancel and Escape', async () => {
    stub({ me: () => meWith({ 'inventory.consume': assigned }) });
    const { sheet, close } = await renderSheet();
    const action = await within(sheet).findByRole('button', { name: 'Ghi vật tư đã dùng' });
    fireEvent.click(action);
    await screen.findByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' });
    fireEvent.click(await screen.findByRole('button', { name: 'Hủy' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' })).toBeNull(),
    );
    expect(document.activeElement).toBe(action);

    fireEvent.click(action);
    await screen.findByText('Định mức: 2 ml');
    // Escape: the browser closes the top dialog and fires its close event.
    act(() =>
      (
        screen.getByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' }) as HTMLDialogElement
      ).close(),
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' })).toBeNull(),
    );
    expect(document.activeElement).toBe(action);
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Peel da' })).toBeTruthy();
  });

  it('closes the dialog and hides the action when access is revoked during use', async () => {
    let permissions: Record<string, Scope> = { 'inventory.consume': assigned };
    const calls = stub({
      me: () => meWith(permissions),
      options: () => {
        permissions = {};
        return problem(403, 'FORBIDDEN');
      },
    });
    const { sheet } = await renderSheet();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Ghi vật tư đã dùng' }));
    await waitFor(() =>
      expect(within(sheet).queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull(),
    );
    expect(screen.queryByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' })).toBeNull();
    expect(within(sheet).queryByText('Chưa trừ kho')).toBeNull();
    expect(calls.filter((c) => c.path === '/me').length).toBeGreaterThanOrEqual(2);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });
});
