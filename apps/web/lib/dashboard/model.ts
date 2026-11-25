// Overview cards (S5-15a). The server decides which cards exist; a key missing from `cards` is not
// shown and never replaced by 0.
import { dashboardCardAnyOf, type DashboardCardKey, type DashboardResponse } from '@spamkt/shared';
import { can, type Me } from '@/lib/auth/use-me';

// Display order. Cards without `href` have no target screen yet (S5-13/14): plain cards, no link.
export const DASHBOARD_CARD_VIEWS: readonly {
  key: DashboardCardKey;
  href?: (today: string) => string;
}[] = [
  { key: 'unansweredChats', href: () => '/hop-chat' },
  { key: 'appointmentsToday', href: (today) => `/lich-hen?tab=ngay&date=${today}` },
  { key: 'appointmentsPending', href: () => '/lich-hen?tab=cho-duyet' },
  { key: 'affectedAppointments' },
  { key: 'unacknowledged' },
  { key: 'timeOffPending' },
  { key: 'newCustomers7d', href: () => '/khach-hang' },
  { key: 'zaloAlerts', href: () => '/cai-dat/kenh-zalo' },
  { key: 'autoPausedCampaigns', href: () => '/campaign?trang-thai=auto_paused' },
];

export interface VisibleCard {
  key: DashboardCardKey;
  count: number;
  href?: string;
  overdue?: number;
  slaMinutes?: number | null;
  capped?: boolean;
}

export function visibleCards(response: DashboardResponse, today: string): VisibleCard[] {
  const { cards } = response;
  return DASHBOARD_CARD_VIEWS.flatMap<VisibleCard>(({ key, href }) => {
    const link = href ? { href: href(today) } : {};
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
    const count = cards[key];
    return count === undefined ? [] : [{ key, count, ...link }];
  });
}

export const isEmptyDay = (cards: readonly VisibleCard[]): boolean =>
  cards.length > 0 && cards.every((card) => card.count === 0);

/** Only to size the loading skeleton; never a source of numbers. */
export const expectedKeys = (me: Pick<Me, 'permissions'>): DashboardCardKey[] =>
  DASHBOARD_CARD_VIEWS.map(({ key }) => key).filter((key) =>
    dashboardCardAnyOf(key).some((permission) => can(me, permission)),
  );
