// Menu of the signed-in area. An item with `permission` shows only to users who hold it; items are
// added here by the screens that exist (a link to a page that is not built would be a 404).
import type { Permission } from '@spamkt/shared';
import type { AppMessages } from '@/lib/i18n';
import { can, type Me } from '@/lib/auth/use-me';

interface NavItemBase {
  readonly key: keyof AppMessages['shell']['nav'];
  readonly href: string;
  readonly group: 'workspace' | 'manage';
}

export type NavItem = NavItemBase &
  (
    | { readonly permission?: Permission; readonly anyOf?: never }
    | { readonly permission?: never; readonly anyOf: readonly Permission[] }
  );

export const NAV_ITEMS: readonly NavItem[] = [
  // Display only: the API scopes every conversation list (S2-17).
  { key: 'inbox', href: '/hop-chat', permission: 'chat.view', group: 'workspace' },
  { key: 'staff', href: '/nhan-vien', permission: 'user.manage', group: 'manage' },
  { key: 'roles', href: '/vai-tro', permission: 'role.manage', group: 'manage' },
  // Display only: the API decides who may read the trail (audit.view at scope all, the owner).
  { key: 'auditLog', href: '/cai-dat/nhat-ky', permission: 'audit.view', group: 'manage' },
  // Owner and managers (Q-24 (a)); the API scopes the health board to the user's branches.
  { key: 'channels', href: '/cai-dat/kenh-zalo', permission: 'channel.view', group: 'manage' },
  { key: 'settings', href: '/cai-dat', permission: 'tenant.settings', group: 'manage' },
];

export const visibleNavItems = (
  me: Pick<Me, 'permissions'>,
  items: readonly NavItem[] = NAV_ITEMS,
) =>
  items.filter((item) =>
    item.anyOf !== undefined
      ? item.anyOf.some((permission) => can(me, permission))
      : item.permission === undefined || can(me, item.permission),
  );

export const isNavCurrent = (item: NavItem, pathname: string): boolean =>
  pathname === item.href || (item.href !== '/cai-dat' && pathname.startsWith(`${item.href}/`));

export const homePath = (me: Pick<Me, 'permissions'>): '/hop-chat' | '/tai-khoan' =>
  can(me, 'chat.view') ? '/hop-chat' : '/tai-khoan';

export const navGroups = (items: readonly NavItem[]) =>
  (['workspace', 'manage'] as const)
    .map((key) => ({ key, items: items.filter((item) => item.group === key) }))
    .filter((group) => group.items.length > 0);
