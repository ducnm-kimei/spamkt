// @vitest-environment jsdom
// S30-04a; invariant 2: "Dùng buổi đầu ngay" sells a package, then opens the walk-in dialog on the
// line just sold. Two separate writes, against a scripted API.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CustomerProfile } from '../components/customers/customer-profile';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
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

const CUSTOMER = uid(70);
const [Q1, Q3] = [uid(2), uid(3)];
const PEEL = uid(6);
const [ITEM, ITEM2, OLD] = [uid(20), uid(21), uid(22)];
const WALK_IN = 'Khách đến, dùng dịch vụ';
const USE_NOW = 'Dùng buổi đầu ngay';
const SOLD = /Đã tạo gói và đơn\. Nếu chưa dùng được/;

const all = { all: true, branchIds: [], assigned: false, own: false };
const at = (branchId: string) => ({ ...all, all: false, branchIds: [branchId] });
const base: Me['permissions'] = {
  'customer.view': all,
  'customer.package': all,
  'customer.order': all,
  'customer.payment': all,
  'appointment.create': all,
  'appointment.approve': all,
};
const actor = (permissions: Me['permissions']): Me => ({
  ...ownerMe,
  memberships: [],
  permissions,
});

const summary = {
  id: CUSTOMER,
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
};
const line = (id: string) => ({
  id,
  serviceId: PEEL,
  serviceName: 'Peel da',
  sessionsIncluded: 5,
  used: 0,
  remaining: 5,
});
const pkg = (n: number, title: string, items: ReturnType<typeof line>[]) => ({
  id: uid(n),
  title,
  kind: 'sessions',
  branchId: null,
  branchName: null,
  expiresOn: null,
  status: 'active',
  displayStatus: 'active',
  createdAt: '2026-12-01T03:00:00.000Z',
  usedSessions: 0,
  referencePriceVnd: null,
  internalNote: null,
  items,
});

interface Options {
  me?: Me;
  /** The lines of the package that gets sold. */
  sold?: string[];
  /** What the package list holds after the sale; default: the old package and the sold one. */
  listAfter?: unknown[];
  sale?: () => Response;
  walkIn?: () => Response;
}
async function setup(options: Options = {}) {
  const sold = pkg(30, 'Gói mới', (options.sold ?? [ITEM]).map(line));
  const old = pkg(31, 'Gói cũ', [line(OLD)]);
  let done = false;
  const calls = mockApi((c) => {
    if (c.method === 'POST' && c.path.endsWith('/package-sales')) {
      if (options.sale) return options.sale();
      done = true;
      return json({ package: sold, order: {}, payment: null }, 201);
    }
    if (c.method === 'POST' && c.path.endsWith('/walk-in'))
      return options.walkIn?.() ?? json({ id: uid(90) }, 201);
    if (c.method === 'POST') return json({}, 201);
    if (c.path === '/me') return json(options.me ?? actor(base));
    if (c.path === `/customers/${CUSTOMER}`) return json(summary);
    if (c.path === '/customer-fields') return json({ items: [] });
    if (c.path === '/customer-package-templates') return json({ items: [] });
    if (c.path === '/services')
      return json({ items: [{ id: PEEL, name: 'Peel da', priceVnd: 300_000 }] });
    if (c.path === `/customers/${CUSTOMER}/packages`) {
      const items = done ? (options.listAfter ?? [old, sold]) : [];
      return json({ items, nextCursor: null });
    }
    if (c.path.endsWith('/services'))
      return json({
        items: [{ enabled: true, service: { id: PEEL, name: 'Peel da', resourceKind: null } }],
      });
    if (c.path === '/appointments/availability')
      return json({
        exactStartAllowed: false,
        overlapOverrideAllowed: false,
        reason: null,
        slots: [],
        performers: [],
        now: {
          startsAt: '2026-12-24T03:00:00.000Z',
          refusal: null,
          freeResourceIds: [],
          performers: [],
        },
      });
    return undefined;
  });
  renderScreen(<CustomerProfile id={CUSTOMER} initialTab="packages" />);
  await userEvent.click((await screen.findAllByRole('button', { name: 'Tạo gói' }))[0]!);
  await dialog().findByRole('option', { name: 'Peel da' });
  return {
    calls,
    posts: (suffix: string) => calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix)),
  };
}
const dialog = () => within(screen.getByRole('dialog'));
const fill = (label: string, value: string) =>
  fireEvent.change(dialog().getByLabelText(label), { target: { value } });
function fillSale() {
  fill('Tiêu đề', 'Gói mới');
  fill('Dịch vụ dòng 1', PEEL);
  fill('Số buổi dòng 1', '5');
  fill('Thành tiền dòng 1 (đ)', '1000000');
}
const tick = (label: string) => userEvent.click(dialog().getByLabelText(label));
const submit = () => userEvent.click(dialog().getByRole('button', { name: 'Tạo gói' }));
const walkInDialog = async () => within(await screen.findByRole('dialog', { name: WALK_IN }));
const complete = () => dialog().getByRole<HTMLButtonElement>('button', { name: 'Hoàn thành luôn' });
/** The radio of a package line, found by the package title. */
const radio = (name: RegExp) => dialog().findByRole<HTMLInputElement>('radio', { name });
async function sellAndUse(options: Options = {}) {
  const api = await setup(options);
  fillSale();
  await tick(USE_NOW);
  await submit();
  await walkInDialog();
  return api;
}

describe('use the first session right after a sale', () => {
  it('sells once, opens the walk-in on the sold line and completes it', async () => {
    const { posts } = await sellAndUse();
    expect(posts('/package-sales')).toHaveLength(1);
    expect(posts('/package-sales')[0]!.body).not.toHaveProperty('useNow');
    expect(dialog().getByText(SOLD)).toBeTruthy();
    expect((await radio(/Gói mới/)).checked).toBe(true);
    await waitFor(() => expect(complete().disabled).toBe(false));
    await userEvent.click(complete());
    await waitFor(() => expect(posts('/walk-in')).toHaveLength(1));
    const [call] = posts('/walk-in');
    expect(call!.body).toEqual({
      branchId: Q1,
      serviceId: PEEL,
      customerPackageItemId: ITEM,
      finish: 'complete',
    });
    expect(call!.headers['idempotency-key']).toBeTruthy();
  });

  it('is not ticked by default: the sale stays a sale', async () => {
    const { posts } = await setup();
    fillSale();
    expect(dialog().getByLabelText<HTMLInputElement>(USE_NOW).checked).toBe(false);
    await submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts('/package-sales')).toHaveLength(1);
  });

  it.each([
    [
      'without appointment.approve',
      actor(Object.fromEntries(Object.entries(base).filter(([k]) => k !== 'appointment.approve'))),
    ],
    ['when approve is on another branch only', actor({ ...base, 'appointment.approve': at(Q3) })],
  ])('has no box %s', async (_name, me) => {
    await setup({ me });
    expect(dialog().getByLabelText('Tạo đơn')).toBeTruthy();
    expect(dialog().queryByLabelText(USE_NOW)).toBeNull();
  });

  it('has no box for a package of another branch than the sale', async () => {
    await setup();
    // Choose the sale branch by hand, so it no longer follows the package branch.
    fill('Cơ sở bán', Q3);
    fill('Cơ sở bán', Q1);
    fill('Cơ sở', Q3);
    expect(dialog().queryByLabelText(USE_NOW)).toBeNull();
    fill('Cơ sở', Q1);
    expect(dialog().getByLabelText(USE_NOW)).toBeTruthy();
  });

  it('has no box without an order', async () => {
    await setup();
    await tick('Tạo đơn');
    expect(dialog().queryByLabelText(USE_NOW)).toBeNull();
  });

  it.each([403, 500])('a %s sale stays in the sale dialog', async (status) => {
    const { posts } = await setup({ sale: () => problem(status, 'FORBIDDEN') });
    fillSale();
    await tick(USE_NOW);
    await submit();
    expect(await dialog().findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: WALK_IN })).toBeNull();
    expect(posts('/walk-in')).toHaveLength(0);
  });

  it('a refused walk-in keeps the dialog, the error and the note; nothing is sold twice', async () => {
    const { posts } = await sellAndUse({
      walkIn: () => problem(409, 'OUTSIDE_OPENING_HOURS'),
    });
    await waitFor(() => expect(complete().disabled).toBe(false));
    await userEvent.click(complete());
    expect(await dialog().findByText(/Ngoài giờ mở cửa/)).toBeTruthy();
    expect(dialog().getByText(SOLD)).toBeTruthy();
    expect(posts('/package-sales')).toHaveLength(1);
  });

  it('preselects nothing when two lines were sold', async () => {
    await sellAndUse({ sold: [ITEM, ITEM2] });
    const radios = await dialog().findAllByRole<HTMLInputElement>('radio');
    expect(radios.some((r) => r.checked)).toBe(false);
    expect(complete().disabled).toBe(true);
    await userEvent.click((await dialog().findAllByRole('radio', { name: /Gói mới/ }))[0]!);
    await waitFor(() => expect(complete().disabled).toBe(false));
  });

  it('never falls back to "Không chọn gói" while the sold line is missing', async () => {
    await sellAndUse({ listAfter: [] });
    expect((await radio(/Không chọn gói/)).checked).toBe(false);
    expect(dialog().queryByLabelText('Dịch vụ')).toBeNull();
    expect(complete().disabled).toBe(true);
  });
});
