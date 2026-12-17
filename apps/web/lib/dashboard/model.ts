// Overview cards (S5-15a). The server decides which cards exist; a key missing from `cards` is not
// shown and never replaced by 0.
import { dashboardCardAnyOf, type DashboardCardKey, type DashboardResponse } from '@spamkt/shared';
import type { Appointment } from '@/lib/appointments/model';
import { can, type Me } from '@/lib/auth/use-me';
import { reportCoversBranch } from '@/lib/reports/model';

// Display order. Cards without `href` have no target screen yet (S5-13/14): plain cards, no link.
export const DASHBOARD_CARD_VIEWS = [
  { key: 'unansweredChats', href: () => '/hop-chat' },
  { key: 'appointmentsToday', href: (today) => `/lich-hen?tab=ngay&date=${today}` },
  { key: 'appointmentsPending', href: () => '/lich-hen?tab=cho-duyet' },
  { key: 'revenueToday' },
  { key: 'affectedAppointments' },
  { key: 'unacknowledged' },
  { key: 'timeOffPending' },
  { key: 'newCustomers7d', href: () => '/khach-hang' },
  { key: 'zaloAlerts', href: () => '/cai-dat/kenh-zalo' },
  { key: 'autoPausedCampaigns', href: () => '/campaign?trang-thai=auto_paused' },
  { key: 'campaignBookings', href: () => '/campaign' },
] as const satisfies readonly {
  key: DashboardCardKey;
  href?: (today: string) => string;
}[];

// Only configured views have presentation metadata and can become visible cards.
type DashboardViewKey = (typeof DASHBOARD_CARD_VIEWS)[number]['key'];

export interface VisibleCard {
  key: DashboardViewKey;
  count: number;
  completed?: number;
  href?: string;
  overdue?: number;
  slaMinutes?: number | null;
  capped?: boolean;
  /** `count` is integer VND, not a number of items. */
  money?: boolean;
}

export function visibleCards(
  response: DashboardResponse,
  today: string,
  me?: Pick<Me, 'permissions'>,
): VisibleCard[] {
  const { cards } = response;
  return DASHBOARD_CARD_VIEWS.flatMap<VisibleCard>((view) => {
    const { key } = view;
    const link = 'href' in view ? { href: view.href(today) } : {};
    if (key === 'unansweredChats') {
      const card = cards.unansweredChats;
      return card
        ? [
            {
              key,
              count: card.awaiting,
              overdue: card.overdueSla,
              slaMinutes: card.slaMinutes,
              ...link,
            },
          ]
        : [];
    }
    if (key === 'affectedAppointments') {
      const card = cards.affectedAppointments;
      return card ? [{ key, count: card.count, capped: card.capped, ...link }] : [];
    }
    if (key === 'campaignBookings') {
      const card = cards.campaignBookings;
      return card ? [{ key, count: card.bookings, completed: card.completed, ...link }] : [];
    }
    if (key === 'revenueToday') {
      const value = cards.revenueToday;
      // Rechecked against the current `me` so a revoked grant hides the cached amount.
      if (
        value === undefined ||
        !Number.isSafeInteger(value) ||
        !me ||
        !can(me, 'customer.payment')
      ) {
        return [];
      }
      const href = reportCoversBranch(me)
        ? { href: `/bao-cao?from=${today}&to=${today}#doanh-thu` }
        : {};
      return [{ key, count: value, money: true, ...href }];
    }
    const count = cards[key];
    return count === undefined ? [] : [{ key, count, ...link }];
  });
}

export const isEmptyDay = (cards: readonly VisibleCard[]): boolean => {
  // Week totals (campaign bookings) and money (revenue) are not to-dos for today.
  const todo = cards.filter(
    (card) => card.key !== 'campaignBookings' && card.key !== 'revenueToday',
  );
  return todo.length > 0 && todo.every((card) => card.count === 0);
};

export type InventoryNotice = { key: 'lowStock' | 'expiring'; count: number };

/** Server counts are authoritative; current reader access also gates cached responses. */
export function inventoryNotices(
  response: DashboardResponse,
  me: Pick<Me, 'permissions'>,
): InventoryNotice[] {
  const reader = ['inventory.view', 'inventory.manage'].some((permission) => {
    const scope = me.permissions[permission];
    return scope !== undefined && (scope.all || scope.branchIds.length > 0);
  });
  if (!reader || !response.cards.inventory) return [];
  const inventory = response.cards.inventory;
  return (['lowStock', 'expiring'] as const).flatMap((key) =>
    inventory[key] > 0 ? [{ key, count: inventory[key] }] : [],
  );
}

/** Only to size the loading skeleton; never a source of numbers. */
export const expectedKeys = (me: Pick<Me, 'permissions'>): DashboardViewKey[] =>
  DASHBOARD_CARD_VIEWS.map(({ key }) => key).filter((key) =>
    dashboardCardAnyOf(key).some((permission) => can(me, permission)),
  );

// S18-10a: the priority list reuses the same GET /dashboard response. Order is fixed; the
// permission of each row is rechecked against the current `me` so revoked grants hide cached counts.
export type PriorityKey =
  | 'appointmentsPending'
  | 'unacknowledged'
  | 'affectedAppointments'
  | 'unansweredChats'
  | 'timeOffPending'
  | 'zaloAlerts'
  | 'autoPausedCampaigns'
  | 'lowStock'
  | 'expiring';

export interface PriorityRow {
  key: PriorityKey;
  count: number;
  capped?: boolean;
  href: string;
}

export const PRIORITY_MAX = 5;
export const PRIORITY_PHONE_MAX = 3;
export const NEXT_MAX = 5;
export const NEXT_PHONE_MAX = 3;

const PRIORITY_ORDER: readonly PriorityKey[] = [
  'appointmentsPending',
  'unacknowledged',
  'affectedAppointments',
  'unansweredChats',
  'timeOffPending',
  'zaloAlerts',
  'autoPausedCampaigns',
  'lowStock',
  'expiring',
];

export function priorityRows(
  response: DashboardResponse,
  me: Pick<Me, 'permissions'>,
): PriorityRow[] {
  const { cards } = response;
  const dateHref = `/lich-hen?tab=ngay&date=${response.date}`;
  const stock = new Map(inventoryNotices(response, me).map((notice) => [notice.key, notice.count]));
  const canViewAppointments = can(me, 'appointment.view');
  const canApproveAppointments = can(me, 'appointment.approve');
  return PRIORITY_ORDER.flatMap<PriorityRow>((key) => {
    if (key === 'appointmentsPending') {
      const count = cards.appointmentsPending;
      if (!count || count <= 0 || !canViewAppointments || !canApproveAppointments) return [];
      return [{ key, count, href: '/lich-hen?tab=cho-duyet' }];
    }
    if (key === 'unacknowledged') {
      const count = cards.unacknowledged;
      if (!count || count <= 0 || !canViewAppointments) return [];
      return [{ key, count, href: dateHref }];
    }
    if (key === 'affectedAppointments') {
      const card = cards.affectedAppointments;
      if (!card || card.count <= 0 || !canViewAppointments || !canApproveAppointments) return [];
      return [{ key, count: card.count, ...(card.capped ? { capped: true } : {}), href: dateHref }];
    }
    if (key === 'unansweredChats') {
      const card = cards.unansweredChats;
      if (!card || card.awaiting <= 0 || !can(me, 'chat.view')) return [];
      return [{ key, count: card.awaiting, href: '/hop-chat' }];
    }
    if (key === 'timeOffPending') {
      const count = cards.timeOffPending;
      if (!count || count <= 0 || !can(me, 'shift.manage')) return [];
      return [{ key, count, href: '/lich-lam-viec' }];
    }
    if (key === 'zaloAlerts') {
      const count = cards.zaloAlerts;
      if (!count || count <= 0 || !can(me, 'channel.view')) return [];
      return [{ key, count, href: '/cai-dat/kenh-zalo' }];
    }
    if (key === 'autoPausedCampaigns') {
      const count = cards.autoPausedCampaigns;
      const allowed = dashboardCardAnyOf('autoPausedCampaigns').some((permission) =>
        can(me, permission),
      );
      if (!count || count <= 0 || !allowed) return [];
      return [{ key, count, href: '/campaign?trang-thai=auto_paused' }];
    }
    const count = stock.get(key) ?? 0;
    if (count <= 0) return [];
    return [{ key, count, href: '/kho/canh-bao' }];
  }).slice(0, PRIORITY_MAX);
}

const NEXT_STATUSES = new Set<Appointment['status']>(['confirmed', 'checked_in', 'in_progress']);

export function nextAppointments(items: readonly Appointment[], limit = NEXT_MAX): Appointment[] {
  const seen = new Set<string>();
  const kept: Appointment[] = [];
  for (const item of items) {
    if (!NEXT_STATUSES.has(item.status) || seen.has(item.id)) continue;
    seen.add(item.id);
    kept.push(item);
  }
  return kept
    .toSorted((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.id.localeCompare(b.id))
    .slice(0, limit);
}
