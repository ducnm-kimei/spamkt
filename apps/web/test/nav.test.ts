import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SYSTEM_ROLE_TEMPLATES, type SystemRoleKey } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  homePath,
  isNavCurrent,
  NAV_ITEMS,
  navGroups,
  visibleNavItems,
  type NavItem,
} from '../components/app/nav';
import type { Me } from '../lib/auth/use-me';

const NONE = { all: false, branchIds: [], assigned: false, own: false };
const BRANCH = '0190b2c0-0000-7000-8000-00000000000a';
const fromRole = (role: SystemRoleKey): Pick<Me, 'permissions'> => ({
  permissions: Object.fromEntries(
    Object.entries(SYSTEM_ROLE_TEMPLATES[role].grants).map(([permission, scope]) => [
      permission,
      {
        all: scope === 'all',
        branchIds: scope === 'branch' ? [BRANCH] : [],
        assigned: scope === 'assigned',
        own: scope === 'own',
      },
    ]),
  ),
});
const ownerKeys = ['inbox', 'staff', 'roles', 'auditLog', 'channels', 'settings'];

describe('navigation', () => {
  it.each([
    ['owner', ownerKeys],
    ['manager', ['inbox', 'staff', 'roles', 'channels']],
    ['sale', ['inbox']],
    ['technician', ['inbox']],
    ['doctor', ['inbox']],
  ] as const)('shows the ordered menu for %s', (role, keys) => {
    expect(visibleNavItems(fromRole(role)).map((item) => item.key)).toEqual(keys);
  });

  it.each([
    [{ 'chat.view': { ...NONE, assigned: true } }, ['inbox']],
    [{}, []],
    [{ 'chat.view': NONE }, []],
  ])('requires a nonempty scope: %j', (permissions, keys) => {
    expect(visibleNavItems({ permissions }).map((item) => item.key)).toEqual(keys);
  });

  it('links only to existing screens', () => {
    for (const item of visibleNavItems(fromRole('owner'))) {
      expect(['/', '/khach-hang', '/lich-hen']).not.toContain(item.href);
      expect(item.href).not.toContain('san-pham');
    }
    for (const item of NAV_ITEMS) {
      expect(
        existsSync(
          fileURLToPath(new URL(`../app/(main)/(app)${item.href}/page.tsx`, import.meta.url)),
        ),
      ).toBe(true);
    }
  });

  it.each(['tenant.settings', 'channel.view', 'neither'] as const)(
    'accepts anyOf with %s',
    (permission) => {
      const item: NavItem = {
        key: 'settings',
        href: '/cai-dat',
        group: 'manage',
        anyOf: ['tenant.settings', 'channel.view'],
      };
      const permissions = permission === 'neither' ? {} : { [permission]: { ...NONE, all: true } };
      expect(visibleNavItems({ permissions }, [item])).toEqual(
        permission === 'neither' ? [] : [item],
      );
    },
  );

  it.each([
    ['/hop-chat', 'inbox'],
    ['/hop-chat/id', 'inbox'],
    ['/hop-chatx', null],
    ['/cai-dat', 'settings'],
    ['/cai-dat/kenh-zalo', 'channels'],
    ['/cai-dat/kenh-zalo/huong-dan', 'channels'],
    ['/cai-dat/nhat-ky', 'auditLog'],
    ['/nhan-vien/id', 'staff'],
    ['/vai-tro/id', 'roles'],
  ])('marks only the current item for %s', (pathname, key) => {
    expect(
      NAV_ITEMS.filter((item) => isNavCurrent(item, pathname)).map((item) => item.key),
    ).toEqual(key ? [key] : []);
  });

  it.each([
    [{ ...NONE, all: true }, '/hop-chat'],
    [{ ...NONE, branchIds: [BRANCH] }, '/hop-chat'],
    [{ ...NONE, assigned: true }, '/hop-chat'],
    [{ ...NONE, own: true }, '/hop-chat'],
    [NONE, '/tai-khoan'],
    [undefined, '/tai-khoan'],
  ])('chooses a non-root home for scope %j', (scope, path) => {
    const me: Pick<Me, 'permissions'> = {
      permissions: scope ? { 'chat.view': scope } : {},
    };
    expect(homePath(me)).toBe(path);
    expect(homePath(me)).not.toBe('/');
  });

  it.each([
    [fromRole('owner'), ['workspace', 'manage']],
    [fromRole('sale'), ['workspace']],
    [{ permissions: {} }, []],
  ])('omits empty groups and preserves item order: %j', (me, groups) => {
    const items = visibleNavItems(me);
    expect(navGroups(items).map((group) => group.key)).toEqual(groups);
    expect(navGroups(items).flatMap((group) => group.items)).toEqual(items);
  });
});
