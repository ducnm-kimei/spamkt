import type { DashboardResponse } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import type { Me } from '../lib/auth/use-me';
import { expectedKeys, isEmptyDay, visibleCards } from '../lib/dashboard/model';

const DATE = '2026-11-23';
const NONE = { all: false, branchIds: [], assigned: false, own: false };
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
