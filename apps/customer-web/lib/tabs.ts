export const TABS = [
  { id: 'home', segment: null, href: '/', labelKey: 'tabs.home' },
  {
    id: 'treatments',
    segment: 'lieu-trinh',
    href: '/lieu-trinh',
    labelKey: 'tabs.treatments',
  },
  {
    id: 'appointments',
    segment: 'lich-hen',
    href: '/lich-hen',
    labelKey: 'tabs.appointments',
  },
  { id: 'account', segment: 'tai-khoan', href: '/tai-khoan', labelKey: 'tabs.account' },
] as const;

export const TAB_SEGMENTS = TABS.flatMap(({ segment }) => (segment === null ? [] : [segment]));

export function activeTab(pathname: string) {
  return TABS.find((tab) =>
    tab.segment === null
      ? pathname === '/'
      : pathname === tab.href || pathname.startsWith(`${tab.href}/`),
  )?.id;
}
