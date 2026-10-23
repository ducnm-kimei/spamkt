import { describe, expect, it } from 'vitest';
import * as shared from './index.ts';
import {
  PERMISSION_CATALOGUE,
  PERMISSION_SCOPES,
  PERMISSIONS,
  RESERVED_PERMISSION_NAMESPACES,
  customRoleGrantSchema,
  permissionGrantSchema,
  permissionSchema,
  permissionScopeSchema,
} from './index.ts';

// Every permission named in docs/plan/permissions.md §2 (inventory.* as its two named actions),
// plus shift.view (brief §5: Sale "Xem" shifts, Bác sỹ/KTV "Xem / đăng ký").
const DOCUMENTED = [
  'chat.view',
  'chat.send',
  'chat.assign',
  'user.manage',
  'role.manage',
  'channel.connect',
  'customer.view',
  'customer.edit',
  'customer.clinical.view',
  'customer.clinical.note',
  'customer.phone.full',
  'customer.export',
  'conversation.delete',
  'appointment.approve',
  'appointment.create',
  'appointment.view',
  'shift.manage',
  'shift.view',
  'shift.register',
  'campaign.create',
  'campaign.approve',
  'report.view',
  'inventory.view',
  'inventory.consume',
  'tenant.settings',
  'subscription.manage',
];

const entries = Object.entries(PERMISSION_CATALOGUE);
const named = (flag: 'ownerOnly' | 'sensitive') =>
  entries.filter(([, definition]) => definition[flag]).map(([name]) => name);

describe('permission catalogue', () => {
  it('contains exactly the documented permissions, each once', () => {
    expect([...PERMISSIONS].sort()).toEqual([...DOCUMENTED].sort());
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
  });

  it.each(PERMISSIONS)('%s is module.action[.sub] under its module', (name) => {
    expect(name).toMatch(/^[a-z]+(\.[a-z]+){1,2}$/);
    expect(name.split('.')[0]).toBe(PERMISSION_CATALOGUE[name].module);
  });

  it('orders scopes own < assigned < branch < all', () => {
    expect(PERMISSION_SCOPES).toEqual(['own', 'assigned', 'branch', 'all']);
    expect(permissionScopeSchema.safeParse('tenant').success).toBe(false);
  });

  it('keeps channel.connect as the only owner-only permission', () => {
    expect(named('ownerOnly')).toEqual(['channel.connect']);
  });

  it('flags the sensitive permissions of invariant 3 and skin/health data', () => {
    expect(named('sensitive').sort()).toEqual(
      [
        'conversation.delete',
        'customer.clinical.note',
        'customer.clinical.view',
        'customer.export',
        'customer.phone.full',
      ].sort(),
    );
  });

  it('reserves the inventory namespace for Phase 2 with only its named actions', () => {
    expect(RESERVED_PERMISSION_NAMESPACES).toEqual(['inventory']);
    const inventory = entries.filter(([, definition]) => definition.module === 'inventory');
    expect(inventory.map(([name]) => name)).toEqual(['inventory.view', 'inventory.consume']);
    for (const [name, definition] of entries) {
      expect(definition.phase, name).toBe(definition.module === 'inventory' ? 2 : 1);
    }
  });

  it('cannot be changed at runtime', () => {
    expect(Object.isFrozen(PERMISSION_CATALOGUE)).toBe(true);
    expect(Object.isFrozen(PERMISSIONS)).toBe(true);
    for (const [name, definition] of entries) expect(Object.isFrozen(definition), name).toBe(true);
  });

  it.each(['inventory.*', '*', 'chat.*', 'customer.clinical.*', 'chat.delete', 'CHAT.VIEW', ''])(
    'rejects %j (unknown or wildcard)',
    (name) => {
      expect(permissionSchema.safeParse(name).success).toBe(false);
    },
  );

  it('accepts a grant shape and rejects wildcards, unknown scopes and extra fields', () => {
    expect(permissionGrantSchema.parse({ permission: 'chat.view', scope: 'assigned' })).toEqual({
      permission: 'chat.view',
      scope: 'assigned',
    });
    for (const grant of [
      { permission: 'inventory.*', scope: 'all' },
      { permission: 'chat.view', scope: 'tenant' },
      { permission: 'chat.view' },
      { permission: 'chat.view', scope: 'all', delegable: true },
    ]) {
      expect(permissionGrantSchema.safeParse(grant).success, JSON.stringify(grant)).toBe(false);
    }
  });

  it('has shift.view as an ordinary Phase 1 permission (brief §5)', () => {
    expect(PERMISSION_CATALOGUE['shift.view']).toEqual({
      module: 'shift',
      ownerOnly: false,
      sensitive: false,
      phase: 1,
    });
    expect(permissionSchema.parse('shift.view')).toBe('shift.view');
  });

  it('refuses owner-only permissions on a custom role grant, at parse time', () => {
    const connect = { permission: 'channel.connect', scope: 'all' };
    expect(permissionGrantSchema.safeParse(connect).success).toBe(true); // internal shape
    const result = customRoleGrantSchema.safeParse(connect);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['permission']);
    for (const scope of PERMISSION_SCOPES) {
      expect(customRoleGrantSchema.safeParse({ ...connect, scope }).success, scope).toBe(false);
    }
  });

  it.each(PERMISSIONS.filter((name) => !PERMISSION_CATALOGUE[name].ownerOnly))(
    'accepts %s on a custom role grant',
    (permission) => {
      expect(customRoleGrantSchema.parse({ permission, scope: 'own' })).toEqual({
        permission,
        scope: 'own',
      });
    },
  );

  it('custom role grants still reject unknown names, wildcards, scopes and extra fields', () => {
    for (const grant of [
      { permission: 'inventory.*', scope: 'all' },
      { permission: 'chat.view', scope: 'tenant' },
      { permission: 'chat.view', scope: 'all', ownerOnly: false },
    ]) {
      expect(customRoleGrantSchema.safeParse(grant).success, JSON.stringify(grant)).toBe(false);
    }
  });

  it('is data only: no role templates, default grants or checking logic', () => {
    const permissionExports = Object.keys(shared).filter((name) => /permission|role/i.test(name));
    expect(permissionExports.sort()).toEqual(
      [
        'PERMISSIONS',
        'PERMISSION_CATALOGUE',
        'PERMISSION_SCOPES',
        'RESERVED_PERMISSION_NAMESPACES',
        'customRoleGrantSchema',
        'permissionGrantSchema',
        'permissionSchema',
        'permissionScopeSchema',
      ].sort(),
    );
    for (const [name, definition] of entries) {
      expect(Object.keys(definition).sort(), name).toEqual(
        ['module', 'ownerOnly', 'phase', 'sensitive'].sort(),
      );
    }
  });
});
