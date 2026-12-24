export const HOME = { id: 'home', segment: null, href: '/', labelKey: 'tabs.home' } as const;
export const TREATMENTS = {
  id: 'treatments',
  segment: 'lieu-trinh',
  href: '/lieu-trinh',
  labelKey: 'tabs.treatments',
} as const;
export const APPOINTMENTS = {
  id: 'appointments',
  segment: 'lich-hen',
  href: '/lich-hen',
  labelKey: 'tabs.appointments',
} as const;
export const ACCOUNT = {
  id: 'account',
  segment: 'tai-khoan',
  href: '/tai-khoan',
  labelKey: 'tabs.account',
} as const;
export const ORDERS = {
  id: 'orders',
  segment: 'don-hang',
  href: '/don-hang',
  labelKey: 'tabs.orders',
} as const;

/** Tabs with the Phase 2 flag off. */
export const TABS = [HOME, TREATMENTS, APPOINTMENTS, ACCOUNT] as const;
export const ALL_TABS = [...TABS, ORDERS] as const;
export type Tab = (typeof ALL_TABS)[number];

export const TAB_SEGMENTS = ALL_TABS.flatMap(({ segment }) => (segment === null ? [] : [segment]));

export function tabsFor(phase2: boolean): readonly Tab[] {
  return phase2 ? [HOME, TREATMENTS, ORDERS, ACCOUNT] : TABS;
}

export function activeTab(pathname: string, phase2 = false) {
  return tabsFor(phase2).find((tab) =>
    tab.segment === null
      ? pathname === '/'
      : pathname === tab.href || pathname.startsWith(`${tab.href}/`),
  )?.id;
}
