// Overview cards (S5-15a). The server decides which cards exist; a key missing from `cards` is not
// shown and never replaced by 0.
import { dashboardCardAnyOf, type DashboardCardKey, type DashboardResponse } from '@spamkt/shared';
import { can, type Me } from '@/lib/auth/use-me';

// Display order. Cards without `href` have no target screen yet (S5-13/14): plain cards, no link.
export const DASHBOARD_CARD_VIEWS = [
  { key: 'unansweredChats', href: () => '/hop-chat' },
  { key: 'appointmentsToday', href: (today) => `/lich-hen?tab=ngay&date=${today}` },
  { key: 'appointmentsPending', href: () => '/lich-hen?tab=cho-duyet' },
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
}

export function visibleCards(response: DashboardResponse, today: string): VisibleCard[] {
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
    const count = cards[key];
    return count === undefined ? [] : [{ key, count, ...link }];
  });
}

export const isEmptyDay = (cards: readonly VisibleCard[]): boolean => {
  // The campaign bookings card is a week total, not a to-do for today.
  const todo = cards.filter((card) => card.key !== 'campaignBookings');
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
