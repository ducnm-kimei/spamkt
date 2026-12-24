// @vitest-environment jsdom
// S30-03c: "Khách đến, dùng dịch vụ" against a scripted API, opened from its button.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppointmentsPage } from '../components/appointments/appointments-page';
import { WalkInButton } from '../components/appointments/walk-in-button';
import { WalkInDialog, type WalkInCustomer } from '../components/appointments/walk-in-dialog';
import { CustomerProfile } from '../components/customers/customer-profile';
import type { Me } from '../lib/auth/use-me';
import { CUSTOMER_KEYS } from '../lib/inbox/customer';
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

const nav = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TITLE = 'Khách đến, dùng dịch vụ';
const Q1 = uid(2);
const Q3 = uid(3);
const PEEL = uid(6);
const FACIAL = uid(7);
const ITEM = uid(20);
const CUSTOMER = uid(70);
const [LAN, MAI, HOA] = [uid(8), uid(9), uid(10)];
const ROOM = uid(11);

const all = { all: true, branchIds: [], assigned: false, own: false };
const at = (branchId: string) => ({ ...all, all: false, branchIds: [branchId] });
const base: Me['permissions'] = {
  'customer.view': all,
  'appointment.create': all,
  'appointment.approve': all,
};
const actor = (permissions: Me['permissions'], branches = [ownerMe.branches[0]!]): Me => ({
  ...ownerMe,
  memberships: [],
  branches,
  permissions,
});
const seller = actor({ ...base, 'customer.package': all });
const cashier = actor(base);

const pkg = (over: Record<string, unknown> = {}) => ({
  id: uid(30),
  title: 'Gói da',
  branchId: null,
  branchName: null,
  expiresOn: null,
  status: 'active',
  displayStatus: 'active',
  createdAt: '2026-12-01T03:00:00.000Z',
  items: [
    {
      id: ITEM,
      serviceId: PEEL,
      serviceName: 'Peel da',
      sessionsIncluded: 6,
      used: 2,
      remaining: 4,
    },
  ],
  ...over,
});
const page = (...items: unknown[]) => json({ items, nextCursor: null });
const service = (id: string, name: string, resourceKind: string | null = null) => ({
  enabled: true,
  service: { id, name, resourceKind },
});
const available = (over: Record<string, unknown> = {}, now: Record<string, unknown> = {}) =>
  json({
    exactStartAllowed: false,
    overlapOverrideAllowed: false,
    reason: null,
    slots: [],
    performers: [],
    now: {
      startsAt: '2026-12-24T03:00:00.000Z',
      refusal: null,
      freeResourceIds: [ROOM],
      performers: [
        { userId: LAN, name: 'Lan', free: true, overlappable: false },
        { userId: MAI, name: 'Mai', free: false, overlappable: true },
        { userId: HOA, name: 'Hoa', free: false, overlappable: false },
      ],
      ...now,
    },
    ...over,
  });

interface Options {
  me?: Me;
  customer?: { id: string; name: string | null } | null;
  packages?: () => Response;
  availability?: () => Response;
  services?: unknown[];
  /** The answer to the n-th send (from 1). */
  send?: (n: number) => Response;
  /** Rendered in place of the bare button and dialog. */
  ui?: ReactNode;
  client?: QueryClient;
  /** Answers the requests of `ui`, asked first. */
  other?: (c: Call) => Response | undefined;
}
/** The smallest parent that owns the dialog. */
function Host({
  me,
  customer,
  onDone,
}: Readonly<{ me: Me; customer?: WalkInCustomer; onDone?: () => void }>) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <WalkInButton me={me} onOpen={() => setOpened(true)} />
      {opened ? (
        <WalkInDialog
          me={me}
          customer={customer}
          onDone={onDone}
          onClose={() => setOpened(false)}
        />
      ) : null}
    </>
  );
}
async function open(options: Options = {}) {
  const onDone = vi.fn();
  let sends = 0;
  const calls = mockApi((c: Call) => {
    const other = options.other?.(c);
    if (other) return other;
    if (c.path === `/customers/${CUSTOMER}/packages`) return options.packages?.() ?? page(pkg());
    if (c.path.endsWith('/services'))
      return json({
        items: options.services ?? [service(PEEL, 'Peel da'), service(FACIAL, 'Chăm sóc da')],
      });
    if (c.path === '/appointments/availability') return options.availability?.() ?? available();
    if (c.path.endsWith('/resources'))
      return json({
        items: [
          { id: ROOM, name: 'Phòng 1', kind: 'room', status: 'active' },
          { id: uid(12), name: 'Phòng 2', kind: 'room', status: 'active' },
          { id: uid(13), name: 'Phòng cũ', kind: 'room', status: 'archived' },
          { id: uid(14), name: 'Máy laser', kind: 'machine', status: 'active' },
        ],
      });
    if (c.method === 'POST') {
      sends += 1;
      return options.send?.(sends) ?? json({ id: uid(90) }, 201);
    }
    throw new Error(`Unexpected request: ${c.method} ${c.path}`);
  });
  const customer =
    options.customer === null ? undefined : (options.customer ?? { id: CUSTOMER, name: 'Ngọc' });
  renderScreen(
    options.ui ?? <Host me={options.me ?? seller} customer={customer} onDone={onDone} />,
    options.client,
  );
  await userEvent.click(await screen.findByRole('button', { name: TITLE }));
  return {
    onDone,
    calls,
    posts: () => calls.filter((c) => c.method === 'POST'),
    count: (suffix: string) => calls.filter((c) => c.path.endsWith(suffix)).length,
  };
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string) => userEvent.click(button(name));
const field = (label: string) => screen.getByLabelText<HTMLSelectElement>(label);
const pickLine = async () => userEvent.click(await screen.findByRole('radio', { name: /Peel da/ }));
async function pickService(name = 'Chăm sóc da') {
  await screen.findByRole('option', { name });
  await userEvent.selectOptions(field('Dịch vụ'), name);
}
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

describe('who sees the button', () => {
  const without = (key: string) => {
    const permissions = { ...base };
    delete permissions[key];
    return actor(permissions);
  };
  it.each([
    ['customer.view', without('customer.view')],
    ['appointment.create', without('appointment.create')],
    ['appointment.approve', without('appointment.approve')],
    [
      'approve on a branch of the user',
      {
        ...managerMe,
        memberships: [],
        permissions: {
          'customer.view': at(Q1),
          'appointment.create': at(Q1),
          'appointment.approve': at(Q3),
        },
      } satisfies Me,
    ],
  ])('nobody without %s', (_name, me) => {
    renderScreen(<Host me={me} />);
    expect(screen.queryByRole('button', { name: TITLE })).toBeNull();
  });
});

describe('what is sent', () => {
  it('completes a package line with exactly the chosen ids', async () => {
    const { posts, onDone } = await open();
    expect(screen.getByLabelText<HTMLInputElement>('Khách hàng').value).toBe('Ngọc');
    expect(button('Hoàn thành luôn').disabled).toBe(true);
    await pickLine();
    expect(field('Dịch vụ').value).toBe('Peel da');
    await press('Hoàn thành luôn');
    expect(await screen.findByText('Đã hoàn thành dịch vụ')).toBeTruthy();
    await closed();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.path).toBe(`/customers/${CUSTOMER}/walk-in`);
    expect(posts()[0]!.body).toEqual({
      branchId: Q1,
      serviceId: PEEL,
      customerPackageItemId: ITEM,
      finish: 'complete',
    });
    expect(posts()[0]!.headers['idempotency-key']).toMatch(/^.{8,64}$/);
  });

  it('starts with the chosen performer and room', async () => {
    const { posts } = await open({
      me: actor({ ...seller.permissions, 'booking.settings': at(Q1) }),
      services: [service(PEEL, 'Peel da', 'room')],
    });
    await pickLine();
    await screen.findByRole('option', { name: 'Lan (đang rảnh)' });
    await screen.findByRole('option', { name: 'Phòng 2 (đang bận)' });
    expect([...field('Phòng/giường').options].map((option) => option.text)).toEqual([
      'Tự chọn phòng đang rảnh',
      'Phòng 1 (đang rảnh)',
      'Phòng 2 (đang bận)',
    ]);
    await userEvent.selectOptions(field('Người thực hiện'), LAN);
    await userEvent.selectOptions(field('Phòng/giường'), ROOM);
    await press('Bắt đầu làm');
    expect(await screen.findByText('Đã bắt đầu làm dịch vụ')).toBeTruthy();
    expect(posts()[0]!.body).toEqual({
      branchId: Q1,
      serviceId: PEEL,
      customerPackageItemId: ITEM,
      performerUserId: LAN,
      resourceId: ROOM,
      finish: 'start',
    });
  });

  it('sends no item id for "Không chọn gói"', async () => {
    const { posts } = await open();
    await userEvent.click(await screen.findByRole('radio', { name: /Không chọn gói/ }));
    await pickService();
    await press('Hoàn thành luôn');
    await closed();
    expect(posts()[0]!.body).toEqual({ branchId: Q1, serviceId: FACIAL, finish: 'complete' });
  });

  it('sends one request for two clicks in the same tick', async () => {
    const { posts } = await open();
    await pickLine();
    const complete = button('Hoàn thành luôn');
    act(() => {
      complete.click();
      complete.click();
    });
    await closed();
    expect(posts()).toHaveLength(1);
  });

  it('uses a new key for each opened dialog', async () => {
    const { posts } = await open();
    await pickLine();
    await press('Hoàn thành luôn');
    await closed();
    await press(TITLE);
    await pickLine();
    await press('Hoàn thành luôn');
    await waitFor(() => expect(posts()).toHaveLength(2));
    const [first, second] = posts().map((c) => c.headers['idempotency-key']);
    expect(second).not.toBe(first);
  });

  it('asks for the customer first when none is given', async () => {
    const { count } = await open({ customer: null });
    expect(screen.getByRole('searchbox', { name: 'Tìm khách' })).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(button('Bắt đầu làm').disabled).toBe(true);
    expect(count('/packages')).toBe(0);
  });
});

describe('the package part', () => {
  it.each([
    ['without customer.package', { me: cashier }],
    ['when the plan has no packages', { packages: () => problem(403, 'PORTAL_DISABLED') }],
  ])('is absent %s, and a service can be sent', async (_name, options: Options) => {
    const { posts, count } = await open(options);
    await pickService();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText('Không tải được gói của khách.')).toBeNull();
    if (options.me) expect(count('/packages')).toBe(0);
    await press('Hoàn thành luôn');
    await closed();
    expect(posts()[0]!.body).not.toHaveProperty('customerPackageItemId');
  });

  it('says there is no package and offers the services', async () => {
    await open({ packages: () => page() });
    expect(await screen.findByText('Khách không có gói còn buổi.')).toBeTruthy();
    await pickService();
    expect(button('Hoàn thành luôn').disabled).toBe(false);
  });

  it('offers a retry after a 500 and still sends a service', async () => {
    const { posts, count } = await open({ packages: () => problem(500, 'INTERNAL') });
    expect(await screen.findByText(/Không tải được gói của khách/)).toBeTruthy();
    const before = count('/packages');
    await press('Thử lại');
    await waitFor(() => expect(count('/packages')).toBe(before + 1));
    await pickService();
    await press('Hoàn thành luôn');
    await closed();
    expect(posts()[0]!.body).toEqual({ branchId: Q1, serviceId: FACIAL, finish: 'complete' });
  });

  it('disables a line that belongs to the other branch', async () => {
    await open({
      me: actor(seller.permissions, ownerMe.branches),
      packages: () => page(pkg({ branchId: Q3, branchName: 'Cơ sở Q3' })),
    });
    expect(field('Cơ sở').value).toBe('');
    expect(screen.queryByRole('radio')).toBeNull();
    await userEvent.selectOptions(field('Cơ sở'), Q1);
    const line = await screen.findByRole<HTMLInputElement>('radio', { name: /Peel da/ });
    expect(line.disabled).toBe(true);
    await userEvent.selectOptions(field('Cơ sở'), Q3);
    await waitFor(() =>
      expect(screen.getByRole<HTMLInputElement>('radio', { name: /Peel da/ }).disabled).toBe(false),
    );
  });
});

describe('who and which room is free now', () => {
  it('labels free, busy and unavailable people', async () => {
    await open();
    await pickLine();
    const option = (name: string) => screen.findByRole<HTMLOptionElement>('option', { name });
    expect((await option('Lan (đang rảnh)')).disabled).toBe(false);
    expect((await option('Mai (đang bận)')).disabled).toBe(false);
    expect((await option('Hoa (không nhận được lúc này)')).disabled).toBe(true);
  });

  it('asks for no room without booking.settings', async () => {
    const { count } = await open({ services: [service(PEEL, 'Peel da', 'room')] });
    await pickLine();
    await screen.findByRole('option', { name: 'Lan (đang rảnh)' });
    expect(screen.queryByLabelText('Phòng/giường')).toBeNull();
    expect(count('/resources')).toBe(0);
  });

  it.each([
    [null, 'Ngoài giờ mở cửa hoặc không kịp làm trước giờ đóng cửa.'],
    ['no_resource', 'Cơ sở chưa có phòng, giường hoặc máy đúng loại mà dịch vụ này cần.'],
  ])('warns about a refusal (reason %s) without blocking', async (reason, text) => {
    await open({ availability: () => available({ reason }, { refusal: 'OUTSIDE_OPENING_HOURS' }) });
    await pickLine();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(button('Hoàn thành luôn').disabled).toBe(false);
    await userEvent.selectOptions(field('Người thực hiện'), MAI);
    expect(screen.queryByText(text)).toBeNull();
  });
});

describe('a refused send', () => {
  const BUSY = 'Người làm hoặc phòng đang bận. Hãy chọn lại.';

  it('SLOT_TAKEN without the override keeps the fields and refetches', async () => {
    const { count } = await open({ send: () => problem(409, 'SLOT_TAKEN') });
    await pickLine();
    await screen.findByRole('option', { name: 'Mai (đang bận)' });
    await userEvent.selectOptions(field('Người thực hiện'), MAI);
    const before = count('/availability');
    await press('Hoàn thành luôn');
    expect(await screen.findByText(BUSY)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Đặt trùng lịch?' })).toBeNull();
    await waitFor(() => expect(count('/availability')).toBeGreaterThan(before));
    expect(field('Người thực hiện').value).toBe(MAI);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /Peel da/ }).checked).toBe(true);
  });

  it('SLOT_TAKEN with the override asks why and resends with the same key', async () => {
    const { posts } = await open({
      availability: () => available({ overlapOverrideAllowed: true }),
      send: (n) => (n === 1 ? problem(409, 'SLOT_TAKEN') : json({ id: uid(90) }, 201)),
    });
    await pickLine();
    await screen.findByRole('option', { name: 'Mai (đang bận)' });
    await press('Hoàn thành luôn');
    await screen.findByRole('dialog', { name: 'Đặt trùng lịch?' });
    await userEvent.selectOptions(field('Lý do đặt trùng'), 'customer_request');
    await press('Vẫn đặt');
    await closed();
    const [first, second] = posts();
    expect(second!.body).toEqual({
      ...first!.body,
      overrideOverlap: true,
      overrideReasonCode: 'customer_request',
    });
    expect(second!.headers['idempotency-key']).toBe(first!.headers['idempotency-key']);
  });

  it.each([
    ['OUTSIDE_OPENING_HOURS', 'Ngoài giờ mở cửa hoặc không kịp làm trước giờ đóng cửa.', true],
    ['PERFORMER_OFF_SHIFT', 'Người làm không có ca lúc này.', true],
    ['PACKAGE_EXHAUSTED', 'Dòng gói này đã hết buổi.', false],
  ])('%s has its own text', async (code, text, keepsLine) => {
    const { count } = await open({ send: () => problem(409, code) });
    await pickLine();
    const before = count('/packages');
    await press('Hoàn thành luôn');
    expect(await screen.findByText(text)).toBeTruthy();
    await waitFor(() => expect(count('/packages')).toBeGreaterThan(before));
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /Peel da/ }).checked).toBe(
      keepsLine,
    );
  });

  it('a 500 locks the fields and "Gửi lại" repeats the same request', async () => {
    const { posts } = await open({
      send: (n) => (n === 1 ? problem(500, 'INTERNAL') : json({ id: uid(90) }, 201)),
    });
    await pickLine();
    await press('Bắt đầu làm');
    expect(
      await screen.findByText('Chưa rõ đã lưu chưa. Bấm Gửi lại, không tạo trùng.'),
    ).toBeTruthy();
    expect(field('Cơ sở').matches(':disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Hoàn thành luôn' })).toBeNull();
    await press('Gửi lại');
    await closed();
    const [first, second] = posts();
    expect(second!.body).toEqual(first!.body);
    expect(second!.headers['idempotency-key']).toBe(first!.headers['idempotency-key']);
  });

  it('a 403 toasts and closes the dialog', async () => {
    const { onDone } = await open({ send: () => problem(403, 'FORBIDDEN') });
    await pickLine();
    await press('Hoàn thành luôn');
    expect(await screen.findByText('Bạn không có quyền thao tác này')).toBeTruthy();
    await closed();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe('an uncertain send outlives the page behind it', () => {
  const failFirst = (n: number) =>
    n === 1 ? problem(500, 'INTERNAL') : json({ id: uid(90) }, 201);
  const summary = (id: string) => ({
    id,
    mergedFromId: null,
    version: 1,
    fullName: 'Ngọc',
    displayName: 'Ngọc',
    phone: null,
    birthDate: null,
    gender: 'female',
    address: null,
    source: 'zalo',
    tier: 'loyal',
    stage: 'consulting',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
    assignees: [],
    tags: [],
    customFields: {},
    identities: [],
    conversations: [],
    canEdit: false,
    avatarUrl: null,
    canRevealPhone: false,
    optedOut: false,
    optedOutAt: null,
    optOutSource: null,
  });
  const profileApi = (failed: () => boolean) => (c: Call) => {
    if (c.path === '/me') return json(seller);
    if (c.path === '/customer-fields') return json({ items: [] });
    if (/^\/customers\/[^/]+$/.test(c.path))
      return failed() ? problem(500, 'INTERNAL') : json(summary(c.path.split('/')[2]!));
    return undefined;
  };
  const expectSameRequest = (posts: Call[]) => {
    expect(posts).toHaveLength(2);
    expect(posts[1]!.path).toBe(posts[0]!.path);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    expect(posts[1]!.headers['idempotency-key']).toBe(posts[0]!.headers['idempotency-key']);
  };

  it.each(['overview', 'packages'])(
    'resends the same request after the profile (%s tab) fails to refetch',
    async (tab) => {
      let failed = false;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { posts } = await open({
        ui: <CustomerProfile id={CUSTOMER} initialTab={tab} />,
        client,
        other: profileApi(() => failed),
        send: failFirst,
      });
      await pickLine();
      await press('Bắt đầu làm');
      await screen.findByRole('button', { name: 'Gửi lại' });
      failed = true;
      await act(() => client.refetchQueries({ queryKey: CUSTOMER_KEYS.summary(CUSTOMER) }));
      await waitFor(() => expect(screen.queryByRole('tabpanel')).toBeNull());
      await press('Gửi lại');
      await closed();
      expectSameRequest(posts());
    },
  );

  it('closes for another customer and stays closed on the way back', async () => {
    const OTHER = uid(71);
    function Profiles() {
      const [id, setId] = useState(CUSTOMER);
      return (
        <>
          <button onClick={() => setId(id === CUSTOMER ? OTHER : CUSTOMER)}>Switch customer</button>
          <CustomerProfile id={id} />
        </>
      );
    }
    await open({ ui: <Profiles />, other: profileApi(() => false) });
    expect(screen.getByRole('dialog', { name: TITLE })).toBeTruthy();
    await press('Switch customer');
    await closed();
    await press('Switch customer');
    await screen.findByRole('button', { name: TITLE });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('resends the same request after the day schedule changes tab', async () => {
    nav.search = 'tab=ngay&date=2026-12-24';
    function Schedule() {
      const [, setSearch] = useState(nav.search);
      const toWeek = () => {
        nav.search = 'tab=tuan&date=2026-12-24';
        setSearch(nav.search);
      };
      return (
        <>
          <button onClick={toWeek}>Browser back</button>
          <AppointmentsPage me={seller} />
        </>
      );
    }
    const { posts } = await open({
      ui: <Schedule />,
      other: (c) => {
        if (c.path === '/appointments') return json({ items: [], truncated: false });
        if (c.path === '/appointments/pending-count') return json({ count: 0 });
        if (c.path === '/customers')
          return json({ items: [{ id: CUSTOMER, name: 'Ngọc', phone: null }], nextCursor: null });
        return undefined;
      },
      send: failFirst,
    });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Tìm khách' }), 'Ngọc');
    await userEvent.click(await screen.findByRole('button', { name: 'Ngọc' }));
    await pickLine();
    await press('Bắt đầu làm');
    await screen.findByRole('button', { name: 'Gửi lại' });
    await press('Browser back');
    expect(screen.getByRole('tab', { name: 'Theo tuần' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    await press('Gửi lại');
    await closed();
    expectSameRequest(posts());
  });
});
