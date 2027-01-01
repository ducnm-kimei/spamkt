import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as shared from './index.ts';
import * as rbac from './rbac.ts';
import * as escalation from './role-escalation.ts';
import * as roles from './roles.ts';
import {
  auditPermissionGrantSchema,
  PERMISSION_CATALOGUE,
  PERMISSION_SCOPES,
  PERMISSIONS,
  RESERVED_PERMISSION_NAMESPACES,
  customRoleGrantSchema,
  isValidPermissionScope,
  permissionGrantSchema,
  permissionSchema,
  permissionScopeSchema,
} from './index.ts';

// Every permission named in docs/plan/permissions.md §2 (inventory.* as its three named actions),
// plus shift.view (brief §5: Sale "Xem" shifts, Bác sỹ/KTV "Xem / đăng ký").
const DOCUMENTED = [
  'chat.view',
  'chat.send',
  'chat.assign',
  'chat.queue',
  'chat.recalled.view',
  'call.answer',
  'user.manage',
  'role.manage',
  'channel.connect',
  'channel.view',
  'customer.view',
  'customer.edit',
  'customer.clinical.view',
  'customer.clinical.note',
  'customer.phone.full',
  'customer.import',
  'customer.export',
  'customer.portal_invite',
  'customer.portal_code_view',
  'customer.package',
  'customer.order',
  'customer.payment',
  'customer.refund',
  'conversation.delete',
  'appointment.approve',
  'appointment.create',
  'appointment.view',
  'booking.settings',
  'portal.settings',
  'shift.manage',
  'shift.view',
  'shift.register',
  'campaign.create',
  'campaign.approve',
  'report.view',
  'inventory.view',
  'inventory.consume',
  'inventory.manage',
  'inventory.cost_view',
  'tenant.settings',
  'subscription.manage',
  'audit.view',
];

// permissions.md §3.7, written out independently of the catalogue.
const VALID_SCOPES: Record<string, string[]> = {
  'channel.connect': ['branch', 'all'],
  'tenant.settings': ['all'],
  'subscription.manage': ['all'],
  'chat.assign': ['branch', 'all'],
  'chat.queue': ['branch', 'all'],
  'chat.recalled.view': ['branch', 'all'],
  'call.answer': ['branch', 'all'],
  'channel.view': ['branch', 'all'],
  'user.manage': ['branch', 'all'],
  'role.manage': ['branch', 'all'],
  'customer.import': ['branch', 'all'],
  'customer.export': ['branch', 'all'],
  'conversation.delete': ['branch', 'all'],
  'appointment.approve': ['branch', 'all'],
  'booking.settings': ['branch', 'all'],
  'portal.settings': ['branch', 'all'],
  'shift.manage': ['branch', 'all'],
  'campaign.create': ['branch', 'all'],
  'campaign.approve': ['branch', 'all'],
  'inventory.view': ['branch', 'all'],
  'inventory.manage': ['branch', 'all'],
  'inventory.cost_view': ['branch', 'all'],
  'audit.view': ['branch', 'all'],
  'chat.view': ['assigned', 'branch', 'all'],
  'chat.send': ['assigned', 'branch', 'all'],
  'customer.view': ['assigned', 'branch', 'all'],
  'customer.edit': ['assigned', 'branch', 'all'],
  'customer.portal_invite': ['assigned', 'branch', 'all'],
  'customer.portal_code_view': ['all'],
  'customer.package': ['assigned', 'branch', 'all'],
  'customer.order': ['assigned', 'branch', 'all'],
  'customer.payment': ['assigned', 'branch', 'all'],
  'customer.refund': ['branch', 'all'],
  'customer.clinical.view': ['assigned', 'branch', 'all'],
  'customer.clinical.note': ['assigned', 'branch', 'all'],
  'customer.phone.full': ['assigned', 'branch', 'all'],
  'appointment.create': ['assigned', 'branch', 'all'],
  'inventory.consume': ['assigned', 'branch', 'all'],
  'shift.view': ['own', 'branch', 'all'],
  'report.view': ['own', 'branch', 'all'],
  'appointment.view': ['own', 'assigned', 'branch', 'all'],
  'shift.register': ['own'],
};

const entries = Object.entries(PERMISSION_CATALOGUE);
const named = (flag: 'systemOnly' | 'sensitive') =>
  entries.filter(([, definition]) => definition[flag]).map(([name]) => name);

// The contract exports of roles.ts (S1-14a), listed explicitly so a new permission/role export
// elsewhere cannot hide behind the roles module.
const ROLES_CONTRACT_EXPORTS: ReadonlySet<string> = new Set([
  'ROLE_ERROR_CODES',
  'ROLE_NAME_MAX_LENGTH',
  'permissionCatalogueEntrySchema',
  'permissionCatalogueResponse',
  'permissionCatalogueResponseSchema',
  'roleCreateRequestSchema',
  'roleGrantsInputSchema',
  'roleListQuerySchema',
  'roleListResponseSchema',
  'roleNameSchema',
  'roleSchema',
  'roleSummarySchema',
  'roleUpdateRequestSchema',
  'roleVersionSchema',
]);

describe('permission catalogue', () => {
  it('contains exactly the documented permissions, each once', () => {
    expect([...PERMISSIONS].sort()).toEqual([...DOCUMENTED].sort());
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
  });

  it.each(PERMISSIONS)('%s is module.action[.sub] under its module', (name) => {
    expect(name).toMatch(/^[a-z]+(\.[a-z][a-z_]*){1,2}$/);
    expect(name.split('.')[0]).toBe(PERMISSION_CATALOGUE[name].module);
  });

  it('orders scopes own < assigned < branch < all', () => {
    expect(PERMISSION_SCOPES).toEqual(['own', 'assigned', 'branch', 'all']);
    expect(permissionScopeSchema.safeParse('tenant').success).toBe(false);
  });

  it('keeps channel.connect and customer.portal_code_view as the only system-only permissions', () => {
    expect(named('systemOnly')).toEqual(['channel.connect', 'customer.portal_code_view']);
  });

  it('refuses customer.portal_code_view on a custom role grant at every scope, including all (S24-03a1)', () => {
    expect(isValidPermissionScope('customer.portal_code_view', 'all')).toBe(true);
    for (const scope of PERMISSION_SCOPES) {
      expect(
        customRoleGrantSchema.safeParse({ permission: 'customer.portal_code_view', scope }).success,
        scope,
      ).toBe(false);
    }
    expect(
      permissionGrantSchema.safeParse({ permission: 'customer.portal_code_view', scope: 'all' })
        .success,
    ).toBe(true);
  });

  it('has chat.queue and channel.view as delegable, non-sensitive Phase 1 permissions at branch/all (P-03 (a), Q-24 (a))', () => {
    for (const permission of ['chat.queue', 'channel.view'] as const) {
      expect(PERMISSION_CATALOGUE[permission]).toMatchObject({
        scopes: ['branch', 'all'],
        systemOnly: false,
        sensitive: false,
        phase: 1,
      });
      for (const scope of ['branch', 'all']) {
        expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(true);
      }
      for (const scope of ['assigned', 'own']) {
        expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(false);
      }
    }
  });

  it('has chat.recalled.view as a sensitive, delegable Phase 1 permission at branch/all only (Q-10, S3-09a)', () => {
    const permission = 'chat.recalled.view';
    expect(PERMISSION_CATALOGUE[permission]).toMatchObject({
      module: 'chat',
      scopes: ['branch', 'all'],
      systemOnly: false,
      sensitive: true,
      phase: 1,
    });
    for (const scope of ['branch', 'all'] as const) {
      expect(isValidPermissionScope(permission, scope)).toBe(true);
      expect(permissionGrantSchema.safeParse({ permission, scope }).success).toBe(true);
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(true);
    }
    for (const scope of ['assigned', 'own'] as const) {
      expect(isValidPermissionScope(permission, scope)).toBe(false);
      expect(permissionGrantSchema.safeParse({ permission, scope }).success).toBe(false);
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(false);
    }
  });

  it('has call.answer as a delegable, non-sensitive Phase 1 permission at branch/all only (Q-108, Q-110, S36-01)', () => {
    const permission = 'call.answer';
    expect(PERMISSION_CATALOGUE[permission]).toEqual({
      module: 'call',
      scopes: ['branch', 'all'],
      systemOnly: false,
      sensitive: false,
      phase: 1,
    });
    for (const scope of ['branch', 'all'] as const) {
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(true);
    }
    for (const scope of ['assigned', 'own'] as const) {
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(false);
    }
  });

  it('has booking.settings as a delegable, non-sensitive Phase 1 permission at branch/all only (Q-40 (1a), S4-05a)', () => {
    const permission = 'booking.settings';
    expect(PERMISSION_CATALOGUE[permission]).toMatchObject({
      module: 'booking',
      scopes: ['branch', 'all'],
      systemOnly: false,
      sensitive: false,
      phase: 1,
    });
    for (const scope of ['branch', 'all'] as const) {
      expect(isValidPermissionScope(permission, scope)).toBe(true);
      expect(permissionGrantSchema.safeParse({ permission, scope }).success).toBe(true);
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(true);
    }
    for (const scope of ['assigned', 'own'] as const) {
      expect(isValidPermissionScope(permission, scope)).toBe(false);
      expect(permissionGrantSchema.safeParse({ permission, scope }).success).toBe(false);
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(false);
    }
  });

  it.each([
    'portal.settings',
    'customer.portal_invite',
    'customer.package',
    'customer.order',
    'customer.payment',
  ] as const)(
    'customer-app and billing permissions (A4, T5): %s is delegable, non-sensitive and Phase 1',
    (permission) => {
      const scopes = VALID_SCOPES[permission];
      expect(PERMISSION_CATALOGUE[permission]).toEqual({
        module: permission.split('.')[0],
        scopes,
        systemOnly: false,
        sensitive: false,
        phase: 1,
      });
      for (const scope of PERMISSION_SCOPES) {
        const valid = scopes?.includes(scope) ?? false;
        expect(isValidPermissionScope(permission, scope)).toBe(valid);
        expect(permissionGrantSchema.safeParse({ permission, scope }).success).toBe(valid);
        expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(valid);
      }
    },
  );

  it('has customer.import as sensitive and delegable at branch/all, immediately before customer.export (Q-66 (4a), S7-02c)', () => {
    const permission = 'customer.import';
    expect(PERMISSION_CATALOGUE[permission]).toMatchObject({
      module: 'customer',
      scopes: ['branch', 'all'],
      systemOnly: false,
      sensitive: true,
      phase: 1,
    });
    expect(PERMISSIONS.indexOf(permission) + 1).toBe(PERMISSIONS.indexOf('customer.export'));
    for (const scope of ['branch', 'all'] as const) {
      expect(isValidPermissionScope(permission, scope)).toBe(true);
      expect(permissionGrantSchema.safeParse({ permission, scope }).success).toBe(true);
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(true);
    }
    for (const scope of ['assigned', 'own'] as const) {
      expect(isValidPermissionScope(permission, scope)).toBe(false);
      expect(permissionGrantSchema.safeParse({ permission, scope }).success).toBe(false);
      expect(customRoleGrantSchema.safeParse({ permission, scope }).success).toBe(false);
    }
  });

  it('flags the sensitive permissions of invariant 3 and skin/health data', () => {
    expect(named('sensitive').sort()).toEqual(
      [
        'chat.recalled.view',
        'conversation.delete',
        'customer.clinical.note',
        'customer.clinical.view',
        'customer.export',
        'customer.import',
        'customer.phone.full',
        'customer.portal_code_view',
        'customer.refund',
        'inventory.cost_view',
      ].sort(),
    );
  });

  it('keeps the inventory namespace reserved to its four named actions', () => {
    expect(RESERVED_PERMISSION_NAMESPACES).toEqual(['inventory']);
    const inventory = entries.filter(([, definition]) => definition.module === 'inventory');
    expect(inventory.map(([name]) => name)).toEqual([
      'inventory.view',
      'inventory.consume',
      'inventory.manage',
      'inventory.cost_view',
    ]);
    for (const [name, definition] of entries) {
      expect(definition.phase, name).toBe(1);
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
      scopes: ['own', 'branch', 'all'],
      systemOnly: false,
      sensitive: false,
      phase: 1,
    });
    expect(permissionSchema.parse('shift.view')).toBe('shift.view');
  });

  it('has audit.view as a delegable, non-sensitive permission (P-02 (a))', () => {
    expect(PERMISSION_CATALOGUE['audit.view']).toEqual({
      module: 'audit',
      scopes: ['branch', 'all'],
      systemOnly: false,
      sensitive: false,
      phase: 1,
    });
  });

  it('lists the valid scopes of permissions.md §3.7, narrowest first and frozen', () => {
    expect(Object.keys(VALID_SCOPES).sort()).toEqual([...PERMISSIONS].sort());
    for (const [name, definition] of entries) {
      expect([...definition.scopes], name).toEqual(VALID_SCOPES[name]);
      expect(Object.isFrozen(definition.scopes), name).toBe(true);
      const order = definition.scopes.map((scope) => PERMISSION_SCOPES.indexOf(scope));
      expect(order, name).toEqual([...order].sort((a, b) => a - b));
    }
  });

  it('match the permissions.md §3.7 table (doc drift fails)', () => {
    const doc = readFileSync(new URL('../../../docs/plan/permissions.md', import.meta.url), 'utf8');
    const section = doc.split(/^7\. Mỗi quyền/m)[1]?.split(/^## /m)[0] ?? '';
    const parsed: Record<string, string[]> = {};
    for (const row of section.split('\n').filter((line) => /^\s+\| `/.test(line))) {
      const [scopes = '', names = ''] = row.split('|').slice(1, -1);
      const ticked = (cell: string) => [...cell.matchAll(/`([a-z._]+)`/g)].map((m) => m[1] ?? '');
      for (const name of ticked(names)) {
        expect(parsed[name], `${name} listed twice`).toBeUndefined();
        parsed[name] = ticked(scopes);
      }
    }
    expect(Object.keys(parsed).sort()).toEqual([...PERMISSIONS].sort());
    for (const [name, definition] of entries) expect(parsed[name], name).toEqual(definition.scopes);
  });

  it('keeps an audit snapshot grant lenient: known names and scopes, any pair', () => {
    expect(auditPermissionGrantSchema.parse({ permission: 'chat.view', scope: 'own' })).toEqual({
      permission: 'chat.view',
      scope: 'own',
    });
    expect(permissionGrantSchema.safeParse({ permission: 'chat.view', scope: 'own' }).success).toBe(
      false,
    );
    for (const grant of [
      { permission: 'inventory.*', scope: 'all' },
      { permission: 'chat.view', scope: 'tenant' },
      { permission: 'chat.view', scope: 'all', extra: true },
    ]) {
      expect(auditPermissionGrantSchema.safeParse(grant).success, JSON.stringify(grant)).toBe(
        false,
      );
    }
  });

  // Every catalogue permission against all four scopes.
  it.each(PERMISSIONS.flatMap((p) => PERMISSION_SCOPES.map((s) => [p, s] as const)))(
    'grant %s at %s is valid only when §3.7 allows it',
    (permission, scope) => {
      const valid = VALID_SCOPES[permission]?.includes(scope) ?? false;
      expect(isValidPermissionScope(permission, scope)).toBe(valid);
      const result = permissionGrantSchema.safeParse({ permission, scope });
      expect(result.success).toBe(valid);
      if (!valid) expect(result.error?.issues.map((issue) => issue.path)).toEqual([['scope']]);
    },
  );

  it('refuses system-only permissions on a custom role grant, at parse time', () => {
    const connect = { permission: 'channel.connect', scope: 'all' };
    expect(permissionGrantSchema.safeParse(connect).success).toBe(true); // internal shape
    const result = customRoleGrantSchema.safeParse(connect);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['permission']);
    for (const scope of PERMISSION_SCOPES) {
      expect(customRoleGrantSchema.safeParse({ ...connect, scope }).success, scope).toBe(false);
    }
  });

  it.each(PERMISSIONS.filter((name) => !PERMISSION_CATALOGUE[name].systemOnly))(
    'accepts %s on a custom role grant at each of its valid scopes only',
    (permission) => {
      for (const scope of PERMISSION_SCOPES) {
        const valid = VALID_SCOPES[permission]?.includes(scope) ?? false;
        const result = customRoleGrantSchema.safeParse({ permission, scope });
        expect(result.success, scope).toBe(valid);
        if (valid) expect(result.data).toEqual({ permission, scope });
      }
    },
  );

  it('custom role grants still reject unknown names, wildcards, scopes and extra fields', () => {
    for (const grant of [
      { permission: 'inventory.*', scope: 'all' },
      { permission: 'chat.view', scope: 'tenant' },
      { permission: 'chat.view', scope: 'all', systemOnly: false },
    ]) {
      expect(customRoleGrantSchema.safeParse(grant).success, JSON.stringify(grant)).toBe(false);
    }
  });

  it('lists every export of roles.ts in the contract whitelist', () => {
    expect(Object.keys(roles).sort()).toEqual([...ROLES_CONTRACT_EXPORTS].sort());
  });

  it('is data only: the catalogue, its scope check and the role templates, no checking logic', () => {
    // Evaluation lives apart, in rbac.ts, role-escalation.ts (S1-08) and the API contracts of roles.ts (S1-14a): only the catalogue
    // modules are data-only.
    const permissionExports = Object.keys(shared).filter(
      (name) =>
        /permission|role/i.test(name) &&
        !(name in rbac) &&
        !(name in escalation) &&
        !ROLES_CONTRACT_EXPORTS.has(name),
    );
    expect(permissionExports.sort()).toEqual(
      [
        'PERMISSIONS',
        'PERMISSION_CATALOGUE',
        'PERMISSION_SCOPES',
        'RESERVED_PERMISSION_NAMESPACES',
        'SYSTEM_ROLE_KEYS',
        'SYSTEM_ROLE_TEMPLATES',
        'auditPermissionGrantSchema',
        'customRoleGrantSchema',
        'isValidPermissionScope',
        'permissionGrantSchema',
        'permissionSchema',
        'permissionScopeSchema',
      ].sort(),
    );
    for (const [name, definition] of entries) {
      expect(Object.keys(definition).sort(), name).toEqual(
        ['module', 'systemOnly', 'phase', 'scopes', 'sensitive'].sort(),
      );
    }
  });
});
