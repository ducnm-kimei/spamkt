// Menu of the signed-in area. An item with `permission` shows only to users who hold it; items are
// added here by the screens that exist (a link to a page that is not built would be a 404).
import type { Permission } from '@spamkt/shared';
import type { AppMessages } from '@/lib/i18n';
import { can, type Me } from '@/lib/auth/use-me';

export interface NavTab {
  readonly key: string;
  readonly href: string;
  readonly permission?: Permission;
  readonly exact?: boolean;
}

// Tabs without a permission are personal settings. Display only: the API still checks access.
export const SETTINGS_TABS: readonly NavTab[] = [
  { key: 'info', href: '/cai-dat', permission: 'tenant.settings', exact: true },
  { key: 'branches', href: '/cai-dat/co-so', permission: 'tenant.settings' },
  { key: 'channel', href: '/cai-dat/kenh-zalo', permission: 'channel.view' },
  { key: 'booking', href: '/cai-dat/dat-lich', permission: 'booking.settings' },
  { key: 'shifts', href: '/cai-dat/ca-lam', permission: 'shift.manage' },
  { key: 'voucher', href: '/cai-dat/voucher', permission: 'booking.settings' },
  { key: 'quickReplies', href: '/cai-dat/tin-mau', permission: 'chat.assign' },
  // S3-18l: the tab follows tenant.settings; the page also needs customer.view (the API checks both).
  { key: 'customerData', href: '/cai-dat/du-lieu-khach', permission: 'tenant.settings' },
  { key: 'campaign', href: '/cai-dat/campaign', permission: 'tenant.settings' },
  { key: 'customerApp', href: '/cai-dat/app-khach-hang', permission: 'portal.settings' },
  { key: 'notifications', href: '/cai-dat/thong-bao' },
  { key: 'appearance', href: '/cai-dat/giao-dien' },
  { key: 'install', href: '/cai-dat/ung-dung' },
];

export const STAFF_TABS: readonly NavTab[] = [
  { key: 'staff', href: '/nhan-vien', permission: 'user.manage' },
  { key: 'roles', href: '/vai-tro', permission: 'role.manage' },
];

export const INVENTORY_TABS: readonly NavTab[] = [
  { key: 'products', href: '/kho/san-pham' },
  { key: 'norms', href: '/kho/dinh-muc' },
  { key: 'stock', href: '/kho/ton' },
  { key: 'documents', href: '/kho/phieu' },
  { key: 'purchaseOrders', href: '/kho/don-dat-hang' },
  { key: 'suppliers', href: '/kho/nha-cung-cap' },
  { key: 'alerts', href: '/kho/canh-bao' },
  { key: 'warehouses', href: '/kho/cai-dat' },
];

const inventoryReaderKeys = new Set(['products', 'stock', 'documents', 'alerts']);

export function visibleInventoryTabs(me: Pick<Me, 'permissions'>): readonly NavTab[] {
  const manage = me.permissions['inventory.manage'];
  if (manage && (manage.all || manage.branchIds.length > 0)) return INVENTORY_TABS;
  const view = me.permissions['inventory.view'];
  if (!view || !(view.all || view.branchIds.length > 0 || view.own || view.assigned)) return [];
  return INVENTORY_TABS.filter((tab) => inventoryReaderKeys.has(tab.key));
}

export const visibleTabs = (tabs: readonly NavTab[], me: Pick<Me, 'permissions'>) =>
  tabs.filter((tab) => tab.permission === undefined || can(me, tab.permission));

export const tabMatches = (tab: NavTab, pathname: string): boolean =>
  pathname === tab.href || (!tab.exact && pathname.startsWith(`${tab.href}/`));

interface NavItemBase {
  readonly key: keyof AppMessages['shell']['nav'];
  readonly href: string;
  readonly group: 'workspace' | 'manage';
  readonly feature?: 'inventory';
  readonly tabs?: readonly NavTab[];
}

export type NavItem = NavItemBase &
  (
    | {
        readonly permission?: Permission;
        readonly anyOf?: never;
        readonly allOf?: never;
        readonly tabs?: never;
      }
    | {
        readonly permission?: never;
        readonly anyOf: readonly Permission[];
        readonly allOf?: never;
        readonly tabs?: never;
      }
    | {
        readonly permission?: never;
        readonly anyOf?: never;
        readonly allOf: readonly Permission[];
        readonly tabs?: never;
      }
    | {
        readonly permission?: never;
        readonly anyOf?: never;
        readonly allOf?: never;
        readonly tabs: readonly NavTab[];
      }
  );

export const NAV_ITEMS: readonly NavItem[] = [
  // Everyone lands here; the cards on it follow the permissions (S5-15a).
  { key: 'overview', href: '/', group: 'workspace' },
  // Display only: the API scopes every conversation list (S2-17).
  { key: 'inbox', href: '/hop-chat', permission: 'chat.view', group: 'workspace' },
  // Display only: the API scopes the customer list to what the user may see (S3-18a).
  { key: 'customers', href: '/khach-hang', permission: 'customer.view', group: 'workspace' },
  // Display only: the API checks customer.order and scope on every call.
  { key: 'retail', href: '/ban-le', permission: 'customer.order', group: 'workspace' },
  { key: 'appointments', href: '/lich-hen', permission: 'appointment.view', group: 'workspace' },
  // Own schedule needs shift.view; the appointment part is checked in the page.
  { key: 'myDay', href: '/lich-cua-toi', permission: 'shift.view', group: 'workspace' },
  // Display only: the API scopes the roster and shifts (S5-13n).
  { key: 'schedule', href: '/lich-lam-viec', permission: 'shift.view', group: 'workspace' },
  // Display only: the API checks shift.register / shift.manage and their scope (S5-14a).
  {
    key: 'shiftRequests',
    href: '/lich-lam-viec/nghi',
    anyOf: ['shift.register', 'shift.manage'],
    group: 'workspace',
  },
  // Display only: the API scopes the list to the campaigns the user may see (S6-12a).
  {
    key: 'campaign',
    href: '/campaign',
    anyOf: ['campaign.create', 'campaign.approve'],
    group: 'workspace',
  },
  {
    key: 'inventory',
    href: '/kho',
    anyOf: ['inventory.view', 'inventory.manage'],
    feature: 'inventory',
    group: 'workspace',
  },
  { key: 'reports', href: '/bao-cao', permission: 'report.view', group: 'workspace' },
  { key: 'staff', href: '/nhan-vien', group: 'manage', tabs: STAFF_TABS },
  // Display only: the API decides who may read the trail (audit.view at scope all, the owner).
  { key: 'auditLog', href: '/cai-dat/nhat-ky', permission: 'audit.view', group: 'manage' },
  { key: 'settings', href: '/cai-dat', group: 'manage', tabs: SETTINGS_TABS },
];

export const visibleNavItems = (
  me: Pick<Me, 'permissions'>,
  items: readonly NavItem[] = NAV_ITEMS,
  features: ReadonlySet<string> = new Set(),
) =>
  items.flatMap<NavItem>((item) => {
    if (item.feature !== undefined && !features.has(item.feature)) return [];
    if (item.tabs !== undefined) {
      const first = visibleTabs(item.tabs, me)[0];
      return first ? [{ ...item, href: first.href }] : [];
    }
    const visible =
      item.anyOf !== undefined
        ? item.anyOf.some((permission) => can(me, permission))
        : item.allOf !== undefined
          ? item.allOf.every((permission) => can(me, permission))
          : item.permission === undefined || can(me, item.permission);
    return visible ? [item] : [];
  });

const hrefMatches = (href: string, pathname: string): boolean =>
  pathname === href || pathname.startsWith(`${href}/`);

// Only one item is current: a nested route (/lich-lam-viec/nghi) belongs to the longest matching href.
export const isNavCurrent = (item: NavItem, pathname: string): boolean =>
  item.tabs !== undefined
    ? item.tabs.some((tab) => tabMatches(tab, pathname))
    : hrefMatches(item.href, pathname) &&
      !NAV_ITEMS.some(
        (other) =>
          other.tabs === undefined &&
          other.href.length > item.href.length &&
          hrefMatches(other.href, pathname),
      );

export const navGroups = (items: readonly NavItem[]) =>
  (['workspace', 'manage'] as const)
    .map((key) => ({ key, items: items.filter((item) => item.group === key) }))
    .filter((group) => group.items.length > 0);
