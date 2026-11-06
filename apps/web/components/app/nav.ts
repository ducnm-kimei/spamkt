// Menu of the signed-in area. An item with `permission` shows only to users who hold it; items are
// added here by the screens that exist (a link to a page that is not built would be a 404).
import type { Permission } from '@spamkt/shared';
import type { AppMessages } from '@/lib/i18n';
import { can, type Me } from '@/lib/auth/use-me';

export interface NavItem {
  readonly key: keyof AppMessages['shell']['nav'];
  readonly href: string;
  readonly permission?: Permission;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { key: 'home', href: '/' },
  // Display only: the API scopes every conversation list (S2-17).
  { key: 'inbox', href: '/hop-chat', permission: 'chat.view' },
  { key: 'roles', href: '/vai-tro', permission: 'role.manage' },
  { key: 'settings', href: '/cai-dat', permission: 'tenant.settings' },
  // Owner and managers (Q-24 (a)); the API scopes the health board to the user's branches.
  { key: 'channels', href: '/cai-dat/kenh-zalo', permission: 'channel.view' },
  { key: 'staff', href: '/nhan-vien', permission: 'user.manage' },
  { key: 'account', href: '/tai-khoan' },
  // Display only: the API decides who may read the trail (audit.view at scope all, the owner).
  { key: 'auditLog', href: '/cai-dat/nhat-ky', permission: 'audit.view' },
];

export const visibleNavItems = (
  me: Pick<Me, 'permissions'>,
  items: readonly NavItem[] = NAV_ITEMS,
) => items.filter((item) => item.permission === undefined || can(me, item.permission));
