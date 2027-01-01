import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PERMISSION_CATALOGUE,
  PERMISSIONS,
  SYSTEM_ROLE_KEYS,
  SYSTEM_ROLE_TEMPLATES,
  isValidPermissionScope,
  permissionGrantSchema,
  type Permission,
  type PermissionScope,
} from './index.ts';

// The §2 matrix of docs/plan/permissions.md, encoded independently of the templates: one row per
// permission, cells in column order Chủ sở hữu | Quản lý | Bác sỹ | Sale | KTV, `-` = not granted.
const COLUMNS = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;
const EXPECTED = `
chat.view               all branch all    assigned assigned
chat.send               all branch all    assigned assigned
chat.assign             all branch -      -        -
chat.queue              all branch -      branch   -
chat.recalled.view      all branch -      -        -
call.answer             all branch -      -        -
user.manage             all branch -      -        -
role.manage             all branch -      -        -
channel.connect         all branch -      -        -
channel.view            all branch -      -        -
customer.view           all all    all    assigned assigned
customer.edit           all all    -      assigned -
customer.clinical.view  all all    all    -        assigned
customer.clinical.note  all all    all    -        assigned
customer.phone.full     all all    -      -        -
customer.import         all -      -      -        -
customer.export         all -      -      -        -
customer.portal_invite  all all    -      assigned -
customer.portal_code_view all all  -      -        -
customer.package        all all    -      assigned -
customer.order          all all    -      assigned -
customer.payment        all all    -      assigned -
customer.refund         all all    -      -        -
conversation.delete     all -      -      -        -
appointment.approve     all branch -      -        -
appointment.create      all branch -      assigned -
appointment.view        all branch own    assigned own
booking.settings        all branch -      -        -
portal.settings         all branch -      -        -
shift.manage            all branch -      -        -
shift.view              all branch branch branch   branch
shift.register          -   own    own    -        own
campaign.create         all branch -      -        -
campaign.approve        all branch -      -        -
report.view             all branch own    own      own
inventory.view          all branch all    -        -
inventory.consume       all branch -      -        assigned
inventory.manage       all branch -      -        -
inventory.cost_view    all branch -      -        -
tenant.settings         all -      -      -        -
subscription.manage     all -      -      -        -
audit.view              all -      -      -        -
`;

type Matrix = Record<string, (string | undefined)[]>;

const expected: Matrix = Object.fromEntries(
  EXPECTED.trim()
    .split('\n')
    .map((line) => {
      const [name = '', ...cells] = line.trim().split(/\s+/);
      return [name, cells.map((cell) => (cell === '-' ? undefined : cell))];
    }),
);

/** Parse the §2 table: each backticked name in column 1 gets the first word of each role cell. */
function parseDocMatrix(markdown: string): Matrix {
  const section = markdown.split(/^## 2\. /m)[1]?.split(/^## 3\. /m)[0] ?? '';
  const rows = section.split('\n').filter((line) => line.startsWith('| `'));
  const matrix: Matrix = {};
  for (const row of rows) {
    const [first = '', ...cells] = row.split('|').slice(1, -1);
    const scopes = cells.map((cell) => {
      const word = cell.trim().split(/\s+/)[0];
      return word === '—' ? undefined : word;
    });
    for (const [, name] of first.matchAll(/`([a-z._]+)`/g)) {
      if (name && !name.endsWith('.')) matrix[name] = scopes;
    }
  }
  return matrix;
}

const doc = readFileSync(new URL('../../../docs/plan/permissions.md', import.meta.url), 'utf8');

describe('system role templates', () => {
  it('encode every catalogue permission in the expected matrix', () => {
    expect(Object.keys(expected).sort()).toEqual([...PERMISSIONS].sort());
    for (const [name, cells] of Object.entries(expected)) expect(cells, name).toHaveLength(5);
  });

  it('match permissions.md §2 cell by cell (doc drift fails)', () => {
    const parsed = parseDocMatrix(doc);
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, cells] of Object.entries(expected)) expect(parsed[name], name).toEqual(cells);
  });

  it('are exactly the five system roles, in order', () => {
    expect(SYSTEM_ROLE_KEYS).toEqual(COLUMNS);
    expect(Object.keys(SYSTEM_ROLE_TEMPLATES)).toEqual([...COLUMNS]);
    for (const key of COLUMNS) expect(SYSTEM_ROLE_TEMPLATES[key].key).toBe(key);
    expect(Object.values(SYSTEM_ROLE_TEMPLATES).map((role) => role.name)).toEqual([
      'Chủ sở hữu',
      'Quản lý',
      'Bác sỹ',
      'Sale',
      'KTV',
    ]);
  });

  // Granted and absent cells both: an extra grant or a missing one fails.
  it.each(COLUMNS.map((key, column) => [key, column] as const))(
    '%s grants exactly its matrix column',
    (key, column) => {
      const grants: Record<string, PermissionScope | undefined> = SYSTEM_ROLE_TEMPLATES[key].grants;
      for (const name of PERMISSIONS) expect(grants[name], name).toBe(expected[name]?.[column]);
      for (const name of Object.keys(grants)) expect(PERMISSIONS, name).toContain(name);
    },
  );

  it('use only scopes the catalogue accepts, as valid grants', () => {
    for (const template of Object.values(SYSTEM_ROLE_TEMPLATES)) {
      for (const [permission, scope] of Object.entries(template.grants)) {
        const label = `${template.key} ${permission}`;
        expect(isValidPermissionScope(permission as Permission, scope), label).toBe(true);
        expect(permissionGrantSchema.safeParse({ permission, scope }).success, label).toBe(true);
      }
    }
  });

  it('give system-only permissions to the owner and manager roles only (channel.connect, S15-03c)', () => {
    for (const permission of PERMISSIONS.filter((name) => PERMISSION_CATALOGUE[name].systemOnly)) {
      for (const template of Object.values(SYSTEM_ROLE_TEMPLATES)) {
        expect(permission in template.grants, `${template.key} ${permission}`).toBe(
          template.key === 'owner' || template.key === 'manager',
        );
      }
    }
  });

  it('give the owner every permission at all, except shift.register', () => {
    const owner: Record<string, PermissionScope | undefined> = SYSTEM_ROLE_TEMPLATES.owner.grants;
    for (const name of PERMISSIONS) {
      expect(owner[name], name).toBe(name === 'shift.register' ? undefined : 'all');
    }
  });

  it('keep sensitive permissions off for Sale and KTV, except KTV clinical `assigned` (#87)', () => {
    const sensitive = PERMISSIONS.filter((name) => PERMISSION_CATALOGUE[name].sensitive);
    const { sale, technician } = SYSTEM_ROLE_TEMPLATES;
    for (const name of sensitive) {
      expect(name in sale.grants, `sale ${name}`).toBe(false);
      const clinical = name.startsWith('customer.clinical.');
      expect((technician.grants as Record<string, string>)[name], `technician ${name}`).toBe(
        clinical ? 'assigned' : undefined,
      );
    }
    for (const name of ['customer.import', 'customer.export', 'conversation.delete'] as const) {
      expect(name in SYSTEM_ROLE_TEMPLATES.manager.grants, `manager ${name}`).toBe(false);
    }
  });

  it('leave audit.view off for Quản lý by default, grantable at branch (P-02 (a))', () => {
    expect(SYSTEM_ROLE_TEMPLATES.owner.grants['audit.view']).toBe('all');
    expect('audit.view' in SYSTEM_ROLE_TEMPLATES.manager.grants).toBe(false);
    expect(isValidPermissionScope('audit.view', 'branch')).toBe(true);
  });

  it('grants chat.queue to Sale at branch, never to Bác sỹ or KTV; channel.view to the owner and Quản lý only', () => {
    const { owner, manager, sale, doctor, technician } = SYSTEM_ROLE_TEMPLATES;
    expect(sale.grants['chat.queue']).toBe('branch');
    for (const role of [doctor, technician]) expect(role.grants['chat.queue']).toBeUndefined();
    expect(owner.grants['channel.view']).toBe('all');
    expect(manager.grants['channel.view']).toBe('branch');
    for (const role of [sale, doctor, technician])
      expect(role.grants['channel.view']).toBeUndefined();
  });

  it('grants chat.recalled.view to the owner at all and Quản lý at branch only (Q-10, S3-09a)', () => {
    const { owner, manager, doctor, sale, technician } = SYSTEM_ROLE_TEMPLATES;
    expect(owner.grants['chat.recalled.view']).toBe('all');
    expect(manager.grants['chat.recalled.view']).toBe('branch');
    for (const role of [doctor, sale, technician])
      expect(role.grants['chat.recalled.view'], role.key).toBeUndefined();
    expect(PERMISSION_CATALOGUE['chat.recalled.view']).toMatchObject({
      sensitive: true,
      systemOnly: false,
      scopes: ['branch', 'all'],
    });
  });

  it('grants booking.settings to the owner at all and Quản lý at branch only (Q-40 (1a), S4-05a)', () => {
    const { owner, manager, doctor, sale, technician } = SYSTEM_ROLE_TEMPLATES;
    expect(owner.grants['booking.settings']).toBe('all');
    expect(manager.grants['booking.settings']).toBe('branch');
    for (const role of [doctor, sale, technician])
      expect(role.grants['booking.settings'], role.key).toBeUndefined();
    expect(PERMISSION_CATALOGUE['booking.settings']).toMatchObject({
      sensitive: false,
      systemOnly: false,
      scopes: ['branch', 'all'],
    });
  });

  it('cannot be changed at runtime', () => {
    expect(Object.isFrozen(SYSTEM_ROLE_TEMPLATES)).toBe(true);
    for (const template of Object.values(SYSTEM_ROLE_TEMPLATES)) {
      expect(Object.isFrozen(template), template.key).toBe(true);
      expect(Object.isFrozen(template.grants), template.key).toBe(true);
    }
  });
});
