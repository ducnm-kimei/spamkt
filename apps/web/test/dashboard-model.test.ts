import type { DashboardResponse } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import type { Appointment } from '../lib/appointments/model';
import type { Me } from '../lib/auth/use-me';
import {
  expectedKeys,
  inventoryNotices,
  isEmptyDay,
  nextAppointments,
  priorityRows,
  visibleCards,
} from '../lib/dashboard/model';

const DATE = '2026-11-23';
const NONE = { all: false, branchIds: [], assigned: false, own: false };

describe('inventory notices', () => {
  const reader = { permissions: { 'inventory.view': { ...NONE, branchIds: ['b'] } } };
  it.each([
    {
      lowStock: 3,
      expiring: 2,
      expected: [
        { key: 'lowStock', count: 3 },
        { key: 'expiring', count: 2 },
      ],
    },
    { lowStock: 0, expiring: 2, expected: [{ key: 'expiring', count: 2 }] },
    { lowStock: 0, expiring: 0, expected: [] },
  ])(
    'shows only positive authorized counts: $lowStock / $expiring',
    ({ lowStock, expiring, expected }) => {
      expect(
        inventoryNotices({ date: DATE, cards: { inventory: { lowStock, expiring } } }, reader),
      ).toEqual(expected);
    },
  );
  it('keeps missing keys absent and discards cached counts after revocation', () => {
    expect(inventoryNotices({ date: DATE, cards: {} }, reader)).toEqual([]);
    const response = { date: DATE, cards: { inventory: { lowStock: 2, expiring: 1 } } };
    const revoked: Me['permissions'][] = [
      {},
      { 'inventory.consume': { ...NONE, all: true } },
      { 'inventory.view': { ...NONE, assigned: true } },
    ];
    for (const permissions of revoked) {
      expect(inventoryNotices(response, { permissions })).toEqual([]);
    }
  });
});
const FULL: DashboardResponse = {
  date: DATE,
  cards: {
    unansweredChats: { awaiting: 4, overdueSla: 2, slaMinutes: 30 },
    appointmentsToday: 3,
    appointmentsPending: 1,
    affectedAppointments: { count: 9, capped: true },
    unacknowledged: 2,
    timeOffPending: 1,
    newCustomers7d: 5,
    zaloAlerts: 1,
  },
};

describe('visibleCards', () => {
  it('returns no card (no fake 0) when the server sent none', () => {
    expect(visibleCards({ date: DATE, cards: {} }, DATE)).toEqual([]);
  });

  it('keeps a real 0 from the server', () => {
    const cards = visibleCards({ date: DATE, cards: { appointmentsToday: 0 } }, DATE);
    expect(cards).toEqual([
      { key: 'appointmentsToday', count: 0, href: `/lich-hen?tab=ngay&date=${DATE}` },
    ]);
  });

  it('orders all eight cards and maps the nested ones', () => {
    const cards = visibleCards(FULL, DATE);
    expect(cards.map((card) => card.key)).toEqual([
      'unansweredChats',
      'appointmentsToday',
      'appointmentsPending',
      'affectedAppointments',
      'unacknowledged',
      'timeOffPending',
      'newCustomers7d',
      'zaloAlerts',
    ]);
    expect(cards[0]).toMatchObject({ count: 4, overdue: 2, href: '/hop-chat' });
    expect(cards[3]).toMatchObject({ count: 9, capped: true });
    expect(cards.filter((card) => card.href === undefined).map((card) => card.key)).toEqual([
      'affectedAppointments',
      'unacknowledged',
      'timeOffPending',
    ]);
  });
});

describe('isEmptyDay', () => {
  it('is false without cards, true when every count is 0, false with one count', () => {
    expect(isEmptyDay([])).toBe(false);
    expect(
      isEmptyDay(
        visibleCards({ date: DATE, cards: { appointmentsToday: 0, zaloAlerts: 0 } }, DATE),
      ),
    ).toBe(true);
    expect(
      isEmptyDay(
        visibleCards({ date: DATE, cards: { appointmentsToday: 0, zaloAlerts: 1 } }, DATE),
      ),
    ).toBe(false);
  });

  it('ignores the campaign bookings week total', () => {
    expect(
      isEmptyDay(
        visibleCards(
          {
            date: DATE,
            cards: { appointmentsToday: 0, campaignBookings: { bookings: 3, completed: 2 } },
          },
          DATE,
        ),
      ),
    ).toBe(true);
  });
});

describe('expectedKeys', () => {
  const me = (scope: Record<string, unknown>) =>
    ({ permissions: scope }) as Pick<Me, 'permissions'>;
  it('follows permission scope; an empty scope adds nothing', () => {
    expect(expectedKeys(me({ 'chat.view': { ...NONE, all: true } }))).toEqual(['unansweredChats']);
    expect(expectedKeys(me({ 'chat.view': { ...NONE, branchIds: ['b'] } }))).toEqual([
      'unansweredChats',
    ]);
    expect(expectedKeys(me({ 'chat.view': NONE }))).toEqual([]);
  });
});

describe('autoPausedCampaigns link', () => {
  it('opens the auto-paused campaign list', () => {
    const cards = visibleCards({ date: DATE, cards: { autoPausedCampaigns: 2 } }, DATE);
    expect(cards).toEqual([
      { key: 'autoPausedCampaigns', count: 2, href: '/campaign?trang-thai=auto_paused' },
    ]);
  });
});

describe('campaignBookings', () => {
  it.each([
    { bookings: 3, completed: 2 },
    { bookings: 0, completed: 0 },
  ])('maps the server counts $bookings / $completed', (card) => {
    expect(visibleCards({ date: DATE, cards: { campaignBookings: card } }, DATE)).toEqual([
      {
        key: 'campaignBookings',
        count: card.bookings,
        completed: card.completed,
        href: '/campaign',
      },
    ]);
  });

  it('omits the card when the server omitted its key', () => {
    expect(visibleCards({ date: DATE, cards: {} }, DATE)).toEqual([]);
  });

  it('expects the card for a branch approver', () => {
    expect(
      expectedKeys({ permissions: { 'campaign.approve': { ...NONE, branchIds: ['b'] } } }),
    ).toContain('campaignBookings');
  });

  it('does not expect the card for report.view alone', () => {
    expect(expectedKeys({ permissions: { 'report.view': { ...NONE, all: true } } })).not.toContain(
      'campaignBookings',
    );
  });
});

const ALL = { ...NONE, all: true };
const permissionsMe = (keys: string[], extra: Record<string, unknown> = {}) =>
  ({
    permissions: {
      ...Object.fromEntries(keys.map((key) => [key, ALL])),
      ...extra,
    },
  }) as unknown as Pick<Me, 'permissions'>;

const priorityResponse = (cards: DashboardResponse['cards']): DashboardResponse => ({
  date: DATE,
  cards,
});

describe('priorityRows', () => {
  const fullMe = permissionsMe([
    'appointment.view',
    'appointment.approve',
    'chat.view',
    'shift.manage',
    'channel.view',
    'campaign.create',
    'inventory.view',
  ]);

  it('orders every positive key and slices to five items', () => {
    const rows = priorityRows(
      priorityResponse({
        appointmentsPending: 1,
        unacknowledged: 2,
        affectedAppointments: { count: 3, capped: false },
        unansweredChats: { awaiting: 4, overdueSla: 0, slaMinutes: 15 },
        timeOffPending: 5,
        zaloAlerts: 6,
        autoPausedCampaigns: 7,
        inventory: { lowStock: 8, expiring: 9 },
      }),
      fullMe,
    );
    expect(rows).toEqual([
      { key: 'appointmentsPending', count: 1, href: '/lich-hen?tab=cho-duyet' },
      { key: 'unacknowledged', count: 2, href: `/lich-hen?tab=ngay&date=${DATE}` },
      { key: 'affectedAppointments', count: 3, href: `/lich-hen?tab=ngay&date=${DATE}` },
      { key: 'unansweredChats', count: 4, href: '/hop-chat' },
      { key: 'timeOffPending', count: 5, href: '/lich-lam-viec' },
    ]);
    expect(
      priorityRows(priorityResponse({ appointmentsPending: 0, zaloAlerts: 0 }), fullMe),
    ).toEqual([]);
    expect(priorityRows(priorityResponse({}), fullMe)).toEqual([]);
  });

  it('keeps the fixed order for later keys including alerts, campaigns and stock', () => {
    const rows = priorityRows(
      priorityResponse({
        zaloAlerts: 2,
        autoPausedCampaigns: 3,
        inventory: { lowStock: 4, expiring: 5 },
        timeOffPending: 1,
      }),
      fullMe,
    );
    expect(rows.map((row) => row.key)).toEqual([
      'timeOffPending',
      'zaloAlerts',
      'autoPausedCampaigns',
      'lowStock',
      'expiring',
    ]);
    expect(rows.map((row) => row.href)).toEqual([
      '/lich-lam-viec',
      '/cai-dat/kenh-zalo',
      '/campaign?trang-thai=auto_paused',
      '/kho/canh-bao',
      '/kho/canh-bao',
    ]);
  });

  it('needs both view and approve for pending and affected appointments', () => {
    const response = priorityResponse({
      appointmentsPending: 2,
      affectedAppointments: { count: 1, capped: false },
    });
    expect(priorityRows(response, permissionsMe(['appointment.approve']))).toEqual([]);
    expect(priorityRows(response, permissionsMe(['appointment.view']))).toEqual([]);
  });

  it('maps affected capped and hides stock rows without an inventory reader grant', () => {
    const rows = priorityRows(
      priorityResponse({
        affectedAppointments: { count: 9, capped: true },
        inventory: { lowStock: 3, expiring: 2 },
      }),
      permissionsMe(['appointment.view', 'appointment.approve'], { 'inventory.consume': ALL }),
    );
    expect(rows).toEqual([
      {
        key: 'affectedAppointments',
        count: 9,
        capped: true,
        href: `/lich-hen?tab=ngay&date=${DATE}`,
      },
    ]);
  });
});

const appointment = (id: string, startsAt: string, status: Appointment['status']): Appointment => ({
  id,
  branchId: 'b',
  serviceId: 's',
  serviceName: 'Dịch vụ',
  status,
  version: 1,
  startsAt,
  endsAt: startsAt,
  blockedUntil: startsAt,
  customer: { id: null, name: 'Khách' },
  contactName: null,
  contactPhoneE164: null,
  source: 'staff',
  customerNotNotified: false,
  customerNote: null,
  internalNote: null,
  performerName: null,
  performerUserId: null,
  resourceId: null,
});

describe('nextAppointments', () => {
  it('keeps only visible statuses, drops duplicate ids first-wins and sorts by time then id', () => {
    const items = [
      appointment('b', '2026-11-03T03:00:00.000Z', 'in_progress'),
      appointment('a', '2026-11-03T03:00:00.000Z', 'confirmed'),
      appointment('c', '2026-11-03T02:00:00.000Z', 'checked_in'),
      appointment('pending', '2026-11-03T01:00:00.000Z', 'pending'),
      appointment('completed', '2026-11-03T04:00:00.000Z', 'completed'),
      appointment('c', '2026-11-03T09:00:00.000Z', 'confirmed'),
      appointment('proposed', '2026-11-03T01:30:00.000Z', 'proposed'),
      appointment('cancelled', '2026-11-03T01:45:00.000Z', 'cancelled'),
      appointment('no-show', '2026-11-03T01:50:00.000Z', 'no_show'),
      appointment('rejected', '2026-11-03T01:55:00.000Z', 'rejected'),
    ];
    const next = nextAppointments(items);
    expect(next.map((item) => item.id)).toEqual(['c', 'a', 'b']);
    expect(
      next.every((item) => ['confirmed', 'checked_in', 'in_progress'].includes(item.status)),
    ).toBe(true);
    expect(next.find((item) => item.id === 'c')?.startsAt).toBe('2026-11-03T02:00:00.000Z');
    expect(nextAppointments(items, 2).map((item) => item.id)).toEqual(['c', 'a']);
  });

  it('caps at the default limit of five and returns empty for empty input', () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      appointment(
        `0${7 - index}`,
        new Date(Date.parse('2026-11-03T02:00:00.000Z') + index * 60_000).toISOString(),
        'confirmed',
      ),
    );
    const next = nextAppointments(items);
    expect(next).toHaveLength(5);
    expect(next.map((item) => item.id)).toEqual(['07', '06', '05', '04', '03']);
    expect(nextAppointments([])).toEqual([]);
  });
});

describe('revenueToday', () => {
  const BRANCHES = { ...NONE, branchIds: ['b'] };
  const response = (value: unknown): DashboardResponse => ({
    date: DATE,
    cards: { revenueToday: value as number },
  });
  const payer = permissionsMe(['customer.payment']);
  const HREF = `/bao-cao?from=${DATE}&to=${DATE}#doanh-thu`;

  it('omits the card when the server omitted its key', () => {
    expect(visibleCards({ date: DATE, cards: {} }, DATE, payer)).toEqual([]);
  });

  it.each([0, -500_000, 1_250_000])('keeps the server value %s', (value) => {
    expect(visibleCards(response(value), DATE, payer)).toEqual([
      { key: 'revenueToday', count: value, money: true },
    ]);
  });

  it.each([1.5, '900', null, Number.NaN])('rejects the value %s', (value) => {
    expect(visibleCards(response(value), DATE, payer)).toEqual([]);
  });

  it('needs a current customer.payment grant', () => {
    expect(visibleCards(response(900), DATE)).toEqual([]);
    expect(visibleCards(response(900), DATE, permissionsMe(['report.view']))).toEqual([]);
    expect(
      visibleCards(response(900), DATE, permissionsMe([], { 'customer.payment': NONE })),
    ).toEqual([]);
  });

  it.each([
    ['no report.view', {}],
    ['report.view own', { 'report.view': { ...NONE, own: true } }],
  ])('has no link with %s', (_name, report) => {
    const me = permissionsMe([], {
      'customer.payment': { ...NONE, assigned: true },
      ...report,
    });
    const [card] = visibleCards(response(900), DATE, me);
    expect(card?.key).toBe('revenueToday');
    expect(card?.href).toBeUndefined();
  });

  it.each([ALL, BRANCHES])('links to the report for report.view %o', (scope) => {
    const me = permissionsMe(['customer.payment'], { 'report.view': scope });
    expect(visibleCards(response(900), DATE, me)[0]?.href).toBe(HREF);
  });

  it('sits directly after the pending appointments', () => {
    const cards = visibleCards(
      {
        date: DATE,
        cards: {
          appointmentsToday: 1,
          appointmentsPending: 1,
          newCustomers7d: 1,
          revenueToday: 900,
        },
      },
      DATE,
      payer,
    );
    expect(cards.map((card) => card.key)).toEqual([
      'appointmentsToday',
      'appointmentsPending',
      'revenueToday',
      'newCustomers7d',
    ]);
  });

  it('is money, not a to-do, for the empty-day line', () => {
    const day = { date: DATE, cards: { appointmentsToday: 0, revenueToday: 900 } };
    expect(isEmptyDay(visibleCards(day, DATE, payer))).toBe(true);
    expect(isEmptyDay(visibleCards(response(900), DATE, payer))).toBe(false);
  });

  it('is expected in the skeleton only with customer.payment', () => {
    expect(expectedKeys(payer)).toContain('revenueToday');
    expect(expectedKeys(permissionsMe(['report.view']))).not.toContain('revenueToday');
  });

  it('adds no priority row', () => {
    expect(priorityRows(response(900), payer)).toEqual([]);
  });
});
