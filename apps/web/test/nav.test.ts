import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SYSTEM_ROLE_TEMPLATES, type SystemRoleKey } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  isNavCurrent,
  NAV_ITEMS,
  navGroups,
  visibleNavItems,
  visibleTabs,
  SETTINGS_TABS,
  tabMatches,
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
const ownerKeys = [
  'overview',
  'inbox',
  'customers',
  'retail',
  'appointments',
  'myDay',
  'schedule',
  'shiftRequests',
  'campaign',
  'reports',
  'staff',
  'auditLog',
  'settings',
];

describe('navigation', () => {
  it.each([
    ['owner', ownerKeys],
    [
      'manager',
      [
        'overview',
        'inbox',
        'customers',
        'retail',
        'appointments',
        'myDay',
        'schedule',
        'shiftRequests',
        'campaign',
        'reports',
        'staff',
        'settings',
      ],
    ],
    [
      'sale',
      [
        'overview',
        'inbox',
        'customers',
        'retail',
        'appointments',
        'myDay',
        'schedule',
        'reports',
        'settings',
      ],
    ],
    [
      'technician',
      [
        'overview',
        'inbox',
        'customers',
        'appointments',
        'myDay',
        'schedule',
        'shiftRequests',
        'reports',
        'settings',
      ],
    ],
    [
      'doctor',
      [
        'overview',
        'inbox',
        'customers',
        'appointments',
        'myDay',
        'schedule',
        'shiftRequests',
        'reports',
        'settings',
      ],
    ],
  ] as const)('shows the ordered menu for %s', (role, keys) => {
    expect(visibleNavItems(fromRole(role)).map((item) => item.key)).toEqual(keys);
  });

  it.each([
    [{ 'chat.view': { ...NONE, assigned: true } }, ['overview', 'inbox', 'settings']],
    [{}, ['overview', 'settings']],
    [{ 'chat.view': NONE }, ['overview', 'settings']],
  ])('requires a nonempty scope: %j', (permissions, keys) => {
    expect(visibleNavItems({ permissions }).map((item) => item.key)).toEqual(keys);
  });

  it('links only to existing screens', () => {
    for (const item of visibleNavItems(fromRole('owner'))) {
      if (item.key !== 'overview') expect(item.href).not.toBe('/');
      expect(item.href).not.toContain('san-pham');
    }
    for (const item of NAV_ITEMS) {
      expect(
        existsSync(
          fileURLToPath(
            new URL(
              `../app/(main)/(app)${item.href === '/' ? '' : item.href}/page.tsx`,
              import.meta.url,
            ),
          ),
        ),
      ).toBe(true);
    }
  });

  // S3-18a; US-CUS-01; brainstorm §3.1; invariant 2: "Khách hàng" follows customer.view alone.
  it.each([
    [{ 'customer.view': { ...NONE, assigned: true } }, ['overview', 'customers', 'settings']],
    [{ 'chat.view': { ...NONE, all: true } }, ['overview', 'inbox', 'settings']],
    [{ 'customer.view': NONE }, ['overview', 'settings']],
  ])('shows the customers entry only with customer.view: %j', (permissions, keys) => {
    expect(visibleNavItems({ permissions }).map((item) => item.key)).toEqual(keys);
  });

  it('puts customers right after inbox and links to /khach-hang', () => {
    const keys = NAV_ITEMS.map((item) => item.key);
    expect(keys.indexOf('customers')).toBe(keys.indexOf('inbox') + 1);
    expect(NAV_ITEMS.find((item) => item.key === 'customers')?.href).toBe('/khach-hang');
  });

  it('shows the retail entry only with customer.order, right after customers', () => {
    const keys = NAV_ITEMS.map((item) => item.key);
    expect(keys.indexOf('retail')).toBe(keys.indexOf('customers') + 1);
    expect(NAV_ITEMS.find((item) => item.key === 'retail')?.href).toBe('/ban-le');
    const shown = (permissions: Me['permissions']) =>
      visibleNavItems({ permissions }).map((item) => item.key);
    expect(shown({ 'customer.order': { ...NONE, assigned: true } })).toContain('retail');
    expect(shown({ 'customer.view': { ...NONE, all: true } })).not.toContain('retail');
    expect(shown({ 'customer.order': NONE })).not.toContain('retail');
    expect(shown({})).not.toContain('retail');
    expect(shown({ 'customer.order': { ...NONE, all: true } })).not.toContain('customers');
  });

  it('marks retail current on /ban-le and customers not', () => {
    const find = (key: string) => NAV_ITEMS.find((item) => item.key === key)!;
    expect(isNavCurrent(find('retail'), '/ban-le')).toBe(true);
    expect(isNavCurrent(find('customers'), '/ban-le')).toBe(false);
  });

  it('shows appointments only with appointment.view', () => {
    expect(visibleNavItems({ permissions: {} }).map((item) => item.key)).not.toContain(
      'appointments',
    );
    expect(
      visibleNavItems({ permissions: { 'appointment.view': { ...NONE, own: true } } }).map(
        (item) => item.key,
      ),
    ).toContain('appointments');
  });

  it('shows myDay right after appointments, only with shift.view', () => {
    const keys = NAV_ITEMS.map((item) => item.key);
    expect(keys.indexOf('myDay')).toBe(keys.indexOf('appointments') + 1);
    expect(visibleNavItems({ permissions: {} }).map((item) => item.key)).not.toContain('myDay');
    const shown = (permissions: Me['permissions']) =>
      visibleNavItems({ permissions }).map((item) => item.key);
    const own = { ...NONE, own: true };
    expect(shown({ 'appointment.view': own })).not.toContain('myDay');
    expect(shown({ 'shift.view': own })).toContain('myDay');
    expect(shown({ 'appointment.view': own, 'shift.view': own })).toContain('myDay');
    expect(shown({})).not.toContain('myDay');
  });

  it('shows the schedule entry only with shift.view, right after appointments', () => {
    const keys = NAV_ITEMS.map((item) => item.key);
    expect(keys.indexOf('schedule')).toBe(keys.indexOf('myDay') + 1);
    expect(NAV_ITEMS.find((item) => item.key === 'schedule')?.href).toBe('/lich-lam-viec');
    const shown = (permissions: Me['permissions']) =>
      visibleNavItems({ permissions }).map((item) => item.key);
    expect(shown({ 'appointment.view': { ...NONE, own: true } })).not.toContain('schedule');
    expect(shown({ 'shift.view': { ...NONE, own: true } })).toContain('schedule');
    expect(shown({ 'shift.view': NONE })).not.toContain('schedule');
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
    ['/khach-hang', 'customers'],
    ['/khach-hang/id', 'customers'],
    ['/khach-hangx', null],
    ['/cai-dat', 'settings'],
    ['/cai-dat/kenh-zalo', 'settings'],
    ['/cai-dat/kenh-zalo/huong-dan', 'settings'],
    ['/cai-dat/nhat-ky', 'auditLog'],
    ['/nhan-vien/id', 'staff'],
    ['/vai-tro/id', 'staff'],
  ])('marks only the current item for %s', (pathname, key) => {
    expect(
      NAV_ITEMS.filter((item) => isNavCurrent(item, pathname)).map((item) => item.key),
    ).toEqual(key ? [key] : []);
  });

  it.each([
    [fromRole('owner'), ['workspace', 'manage']],
    [fromRole('sale'), ['workspace', 'manage']],
    [{ permissions: {} }, ['workspace', 'manage']],
  ])('omits empty groups and preserves item order: %j', (me, groups) => {
    const items = visibleNavItems(me);
    expect(navGroups(items).map((group) => group.key)).toEqual(groups);
    expect(navGroups(items).flatMap((group) => group.items)).toEqual(items);
  });

  // S3-00d3: "Nhân viên & quyền" links to its first permitted tab and hides with neither tab.
  it.each([
    ['owner', fromRole('owner'), '/nhan-vien'],
    ['role.manage only', { permissions: { 'role.manage': { ...NONE, all: true } } }, '/vai-tro'],
    ['neither', { permissions: { 'chat.view': { ...NONE, all: true } } }, undefined],
  ] as const)('links staff to the first permitted tab for %s', (_, me, href) => {
    expect(visibleNavItems(me).find((item) => item.key === 'staff')?.href).toBe(href);
  });
});

// Display only: personal tabs remain available even without business permissions.
describe('settings tabs', () => {
  it.each([
    [
      'owner',
      [
        'info',
        'branches',
        'channel',
        'booking',
        'shifts',
        'voucher',
        'quickReplies',
        'customerData',
        'campaign',
        'customerApp',
        'notifications',
        'appearance',
        'install',
      ],
    ],
    [
      'manager',
      [
        'channel',
        'booking',
        'shifts',
        'voucher',
        'quickReplies',
        'customerApp',
        'notifications',
        'appearance',
        'install',
      ],
    ],
    ['sale', ['notifications', 'appearance', 'install']],
    ['technician', ['notifications', 'appearance', 'install']],
    ['doctor', ['notifications', 'appearance', 'install']],
  ] as const)('shows the permitted tabs for %s', (role, keys) => {
    expect(visibleTabs(SETTINGS_TABS, fromRole(role)).map((tab) => tab.key)).toEqual(keys);
  });
  it.each([
    [{ 'tenant.settings': { ...NONE, all: true } }, true],
    [{ 'campaign.approve': { ...NONE, all: true } }, false],
    [{ 'tenant.settings': NONE }, false],
  ])('shows the campaign tab only with tenant.settings: %j', (permissions, shown) => {
    const keys = visibleTabs(SETTINGS_TABS, { permissions }).map((tab) => tab.key);
    expect(keys.includes('campaign')).toBe(shown);
    expect(SETTINGS_TABS.find((tab) => tab.key === 'campaign')?.href).toBe('/cai-dat/campaign');
    const all = SETTINGS_TABS.map((tab) => tab.key);
    expect(all.indexOf('campaign')).toBe(all.indexOf('customerData') + 1);
  });
  it('places the shifts tab right after booking', () => {
    const tab = SETTINGS_TABS.find((entry) => entry.key === 'shifts');
    expect(tab?.href).toBe('/cai-dat/ca-lam');
    const keys = SETTINGS_TABS.map((entry) => entry.key);
    expect(keys.indexOf('shifts')).toBe(keys.indexOf('booking') + 1);
  });
  it.each([
    [{ 'booking.settings': { ...NONE, all: true } }, true],
    [{ 'booking.settings': NONE }, false],
    [{ 'chat.assign': { ...NONE, all: true } }, false],
  ])('shows the booking tab only with booking.settings: %j', (permissions, shown) => {
    expect(visibleTabs(SETTINGS_TABS, { permissions }).some((tab) => tab.key === 'booking')).toBe(
      shown,
    );
    expect(SETTINGS_TABS.find((tab) => tab.key === 'booking')?.href).toBe('/cai-dat/dat-lich');
    const keys = SETTINGS_TABS.map((tab) => tab.key);
    expect(keys.indexOf('booking')).toBe(keys.indexOf('channel') + 1);
  });
  it.each([
    [{ 'chat.view': { ...NONE, all: true } }, false],
    [{ 'chat.assign': { ...NONE, branchIds: [BRANCH] } }, true],
    [{ 'chat.assign': NONE }, false],
  ])('shows the quick replies tab only with chat.assign: %j', (permissions, shown) => {
    const keys = visibleTabs(SETTINGS_TABS, { permissions }).map((tab) => tab.key);
    expect(keys.includes('quickReplies')).toBe(shown);
    expect(SETTINGS_TABS.find((tab) => tab.key === 'quickReplies')?.href).toBe('/cai-dat/tin-mau');
  });
  // S3-18l; US-CUS-03; brainstorm §3.16; invariant 2: display only, the API checks tenant.settings.
  it.each([
    [{ 'tenant.settings': { ...NONE, all: true } }, true],
    [{ 'chat.assign': { ...NONE, all: true } }, false],
    [{ 'tenant.settings': NONE }, false],
  ])('shows the customer data tab only with tenant.settings: %j', (permissions, shown) => {
    const keys = visibleTabs(SETTINGS_TABS, { permissions }).map((tab) => tab.key);
    expect(keys.includes('customerData')).toBe(shown);
    expect(SETTINGS_TABS.find((tab) => tab.key === 'customerData')?.href).toBe(
      '/cai-dat/du-lieu-khach',
    );
    const all = SETTINGS_TABS.map((tab) => tab.key);
    expect(all.indexOf('customerData')).toBe(all.indexOf('quickReplies') + 1);
  });
  it('keeps the personal tabs for an empty permission map', () => {
    expect(visibleTabs(SETTINGS_TABS, { permissions: {} }).map((tab) => tab.key)).toEqual([
      'notifications',
      'appearance',
      'install',
    ]);
  });
  // S3-19f: every staff member has the notifications tab, before appearance, with no permission.
  it('has a permissionless notifications tab before appearance', () => {
    const keys = SETTINGS_TABS.map((tab) => tab.key);
    expect(keys.indexOf('notifications')).toBe(keys.indexOf('appearance') - 1);
    const tab = SETTINGS_TABS.find((entry) => entry.key === 'notifications');
    expect(tab).toEqual({ key: 'notifications', href: '/cai-dat/thong-bao' });
    expect(tab && tabMatches(tab, '/cai-dat/thong-bao')).toBe(true);
  });
  it.each([
    ['/cai-dat', ['info']],
    ['/cai-dat/nhat-ky', []],
    ['/cai-dat/kenh-zalo/huong-dan', ['channel']],
    ['/cai-dat/co-so', ['branches']],
    ['/cai-dat/dat-lich', ['booking']],
    ['/cai-dat/tin-mau', ['quickReplies']],
    ['/cai-dat/du-lieu-khach', ['customerData']],
    ['/cai-dat/ung-dung', ['install']],
  ] as const)('matches route boundaries for %s', (pathname, keys) => {
    expect(SETTINGS_TABS.filter((tab) => tabMatches(tab, pathname)).map((tab) => tab.key)).toEqual(
      keys,
    );
  });
  it.each([
    ['owner', '/cai-dat'],
    ['manager', '/cai-dat/kenh-zalo'],
    ['sale', '/cai-dat/thong-bao'],
    ['technician', '/cai-dat/thong-bao'],
    ['doctor', '/cai-dat/thong-bao'],
  ] as const)('links settings to the first permitted tab for %s', (role, href) => {
    expect(visibleNavItems(fromRole(role)).find((item) => item.key === 'settings')?.href).toBe(
      href,
    );
  });
});

describe('current nav item', () => {
  it('marks only the nested route when a longer href matches', () => {
    const current = NAV_ITEMS.filter((item) => isNavCurrent(item, '/lich-lam-viec/nghi')).map(
      (item) => item.key,
    );
    expect(current).toEqual(['shiftRequests']);
    expect(
      NAV_ITEMS.filter((item) => isNavCurrent(item, '/lich-lam-viec')).map((item) => item.key),
    ).toEqual(['schedule']);
  });
});
