// S1-22 permission matrix fixture: two fully provisioned tenants (real system roles from
// provision_tenant) with one signed-in user per system role, a multi-branch user, a custom-role
// user, plus factories for fresh targets (staff, branches, roles, sessions). The expected outcome
// of a request is NOT written by hand: `coverageOf` derives it from docs/plan/permissions.md §2
// (parsed here) and the user's assignments (§4). No external service.
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { v7 as uuidv7 } from 'uuid';
import {
  type EffectivePermissions,
  effectivePermissionsOf,
  type Permission,
  PLAN_FEATURE_CAMPAIGN,
  PLAN_FEATURE_INVENTORY,
  PLAN_FEATURE_CUSTOMER_APP,
  type RoleGrants,
  type SystemRoleKey,
} from '@spamkt/shared';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  userCredentials,
  users,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { revokeUserSessions } from '../../src/modules/auth/sessions.repository.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { createProvisionedTenant, createTestPlan } from './provisioned-tenant-fixture.js';
import { openSession } from './session-http.js';
import { eq, sql } from 'drizzle-orm';

export const SYSTEM_COLUMNS = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;
export const PASSWORD = 'Mat khau thu nghiem 123';
export type Loc = 'q1' | 'q3' | 'chain';
export type Scope = 'all' | 'branch' | 'assigned' | 'own';
export type RoleRef = SystemRoleKey | 'custom';

const HEADER_OF: Record<(typeof SYSTEM_COLUMNS)[number], string> = {
  owner: 'Chủ sở hữu',
  manager: 'Quản lý',
  doctor: 'Bác sỹ',
  sale: 'Sale',
  technician: 'KTV',
};

/** permissions.md §2 as `permission -> scope per system role` (index = SYSTEM_COLUMNS; undefined =
 * not granted). Role columns are found by name in the table header, not by position. */
export function parsePermissionsDoc(): Record<string, (Scope | undefined)[]> {
  const doc = readFileSync(
    new URL('../../../../docs/plan/permissions.md', import.meta.url),
    'utf8',
  );
  const section = doc.split(/^## 2\. /m)[1]?.split(/^## 3\. /m)[0] ?? '';
  const lines = section.split('\n');
  const header = lines
    .find((l) => l.startsWith('| Quyền'))
    ?.split('|')
    .slice(1, -1)
    .map((c) => c.trim());
  if (header === undefined) throw new Error('permissions.md §2: table header "| Quyền" not found');
  const columns = SYSTEM_COLUMNS.map((key) => {
    const at = header.indexOf(HEADER_OF[key]);
    if (at < 1) throw new Error(`permissions.md §2: no column "${HEADER_OF[key]}" in the header`);
    return at - 1;
  });
  const matrix: Record<string, (Scope | undefined)[]> = {};
  for (const row of lines.filter((l) => l.startsWith('| `'))) {
    const [first = '', ...cells] = row.split('|').slice(1, -1);
    const scopes = columns.map((at) => {
      const word = cells[at]?.trim().split(/\s+/)[0];
      return word === undefined || word === '—' ? undefined : (word as Scope);
    });
    for (const [, name] of first.matchAll(/`([a-z0-9_]+(?:\.[a-z0-9_]+)+)`/g)) {
      if (name) matrix[name] = scopes;
    }
  }
  return matrix;
}

/** What the custom role of the fixture grants (one harmless assigned-scope permission). */
export const CUSTOM_GRANTS: Partial<Record<Permission, Scope>> = { 'customer.view': 'assigned' };

export interface Assignment {
  readonly loc: Loc;
  readonly role: RoleRef;
}

export interface Actor {
  readonly key: string;
  readonly userId: string;
  readonly assignments: readonly Assignment[];
}

export interface TenantWorld {
  readonly tenantId: string;
  readonly host: string;
  readonly q1: string;
  readonly q3: string;
  readonly roleIds: Record<RoleRef, string>;
  readonly customRoleName: string;
}

export interface World {
  readonly a: TenantWorld;
  readonly b: TenantWorld;
  readonly actors: readonly Actor[];
  /** Access tokens of a user of tenant A whose only session is revoked, and of a disabled user. */
  readonly dead: { readonly revoked: string; readonly disabled: string };
}

const ACTOR_PLAN: readonly (readonly [string, readonly Assignment[]])[] = [
  ['owner', [{ loc: 'chain', role: 'owner' }]],
  ['manager', [{ loc: 'q1', role: 'manager' }]],
  ['doctor', [{ loc: 'chain', role: 'doctor' }]],
  ['sale', [{ loc: 'q3', role: 'sale' }]],
  ['technician', [{ loc: 'q1', role: 'technician' }]],
  [
    'multi',
    [
      { loc: 'q1', role: 'manager' },
      { loc: 'q3', role: 'sale' },
    ],
  ],
  ['custom', [{ loc: 'chain', role: 'custom' }]],
];

let seq = 0;
// Per-run random offset: phone numbers stay unique within a run (monotonic counter) and differ
// between runs against a reused database.
const phoneBase = randomInt(60_000_000);
export const nextPhone = () =>
  `+849${String(40_000_000 + ((phoneBase + ++seq) % 60_000_000)).padStart(8, '0')}`;

/** Branch id of a location, null for the chain-wide one. */
export const branchOf = (t: TenantWorld, loc: Loc): string | null =>
  loc === 'chain' ? null : loc === 'q1' ? t.q1 : t.q3;

async function tenantWorld(label: string, bindHost: (host: string, tenantId: string) => void) {
  const planId = await createTestPlan(50, 500, {
    features: [PLAN_FEATURE_CAMPAIGN, PLAN_FEATURE_INVENTORY, PLAN_FEATURE_CUSTOMER_APP],
  });
  const provisioned = await createProvisionedTenant({ planId, name: `Spa ${label}` });
  const tenantId = provisioned.tenantId;
  const host = `s122-${label}-${uuidv7().slice(-8)}.spa.localhost`;
  bindHost(host, tenantId);
  const customId = uuidv7();
  const customRoleName = `Tuy chinh ${label}`;
  const world = await withTenant(tenantId, async (tx) => {
    const rows = await tx.select().from(roles);
    const ids = Object.fromEntries(
      rows.filter((r) => r.systemKey !== null).map((r) => [r.systemKey, r.id]),
    ) as Record<SystemRoleKey, string>;
    const q1 = (await tx.select().from(branches))[0]!.id;
    const q3 = uuidv7();
    await tx.insert(branches).values({ id: q3, tenantId, name: `Co so 3 ${label}` });
    await tx
      .insert(roles)
      .values({ id: customId, tenantId, name: customRoleName, basedOnRoleId: ids.sale });
    for (const [permissionKey, scope] of Object.entries(CUSTOM_GRANTS)) {
      await tx
        .insert(rolePermissions)
        .values({ tenantId, roleId: customId, permissionKey: permissionKey as Permission, scope });
    }
    return { q1, q3, roleIds: { ...ids, custom: customId } as Record<RoleRef, string> };
  });
  return { tenantId, host, customRoleName, ...world } satisfies TenantWorld;
}

const passwords = new PasswordService();
let passwordHash: string | undefined;

/** An active user with a password and the given assignments. */
export async function addStaff(
  t: TenantWorld,
  assignments: readonly Assignment[],
  status: 'active' | 'invited' | 'disabled' = 'active',
): Promise<string> {
  const userId = uuidv7();
  passwordHash ??= await passwords.hash(PASSWORD);
  await withTenant(t.tenantId, async (tx) => {
    await tx.insert(users).values({
      id: userId,
      tenantId: t.tenantId,
      fullName: 'Nhan vien thu',
      phoneE164: nextPhone(),
      email: `${userId}@spa.vn`,
      status,
      ...(status === 'disabled' ? { disabledAt: new Date() } : {}),
    });
    await tx
      .insert(userCredentials)
      .values({ tenantId: t.tenantId, userId, passwordHash: passwordHash! });
    for (const a of assignments) {
      await tx.insert(userBranchRoles).values({
        tenantId: t.tenantId,
        userId,
        branchId: branchOf(t, a.loc),
        roleId: t.roleIds[a.role],
      });
    }
  });
  return userId;
}

/** A fresh active branch (for routes that change or archive one). */
export async function addBranch(t: TenantWorld): Promise<string> {
  const id = uuidv7();
  await withTenant(t.tenantId, (tx) =>
    tx.insert(branches).values({ id, tenantId: t.tenantId, name: `CS ${id.slice(-12)}` }),
  );
  return id;
}

/** Fresh branch/account per call: removal cannot consume another matrix case's target. */
export async function addChannelAccount(t: TenantWorld): Promise<string> {
  const branchId = await addBranch(t);
  return withTenant(t.tenantId, async (tx) => {
    const [owner] = await tx
      .select({ userId: userBranchRoles.userId })
      .from(userBranchRoles)
      .where(eq(userBranchRoles.roleId, t.roleIds.owner))
      .limit(1);
    if (owner === undefined) throw new Error('FIXTURE_OWNER_MISSING');
    const result = await createChannelAccount(
      tx,
      { tenantId: t.tenantId, branchId, kind: 'zalo_personal', createdBy: owner.userId },
      1,
    );
    if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    return result.id;
  });
}

/** S2-13: a fresh unassigned user conversation (new customer, one inbound text) on a fresh
 * account, so only chain-wide (`all`) scopes reach it. Explicit SQL as spa_app; returns its id. */
export async function addConversation(t: TenantWorld): Promise<string> {
  const accountId = await addChannelAccount(t);
  const [customerId, id] = [uuidv7(), uuidv7()];
  await withTenant(t.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ branchId: string }>(
      sql`SELECT branch_id AS "branchId" FROM channel_accounts WHERE id = ${accountId}`,
    );
    const branchId = rows[0]?.branchId;
    if (branchId === undefined) throw new Error('FIXTURE_ACCOUNT_MISSING');
    // Staff may only send from a connected account.
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${accountId}`,
    );
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${t.tenantId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${t.tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, zalo_msg_id, received_at)
      VALUES (${uuidv7()}, ${t.tenantId}, now(), ${id}, ${accountId}, 'inbound', 'customer',
        'webchat', 'text', ${`z-${uuidv7()}`}, now())`);
  });
  return id;
}

/** S3-10b: a fresh customer of no branch (no appointment, no conversation: ADR 0003 M6), so only
 * chain-wide (`all`) customer scopes reach it. A fresh branch is still added, as before S15-07.
 * Explicit SQL as spa_app; returns its id. */
export async function addCustomer(t: TenantWorld): Promise<string> {
  await addBranch(t);
  const id = uuidv7();
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${t.tenantId}, 'manual')`),
  );
  return id;
}

/** S6-07a: a fresh chain-wide segment (branch_id null: only `all` scopes reach it), created by the
 * tenant's owner. Explicit SQL as spa_app. */
export async function addSegment(t: TenantWorld): Promise<string> {
  const id = uuidv7();
  await withTenant(t.tenantId, async (tx) => {
    const [owner] = await tx
      .select({ userId: userBranchRoles.userId })
      .from(userBranchRoles)
      .where(eq(userBranchRoles.roleId, t.roleIds.owner))
      .limit(1);
    if (owner === undefined) throw new Error('FIXTURE_OWNER_MISSING');
    await tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version,
        created_by)
      VALUES (${id}, ${t.tenantId}, NULL, ${`Nhom ${id.slice(-12)}`}, '{"tiers":["vip"]}'::jsonb, 1,
        ${owner.userId})`);
  });
  return id;
}

/** S2-14a: a fresh retryable message (failed `temporary` staff message of the tenant's owner) in a
 * fresh conversation (addConversation: only `all` scopes reach it). Explicit SQL as spa_app. */
export async function addFailedMessage(t: TenantWorld): Promise<string> {
  const conversationId = await addConversation(t);
  const id = uuidv7();
  await withTenant(t.tenantId, async (tx) => {
    const [owner] = await tx
      .select({ userId: userBranchRoles.userId })
      .from(userBranchRoles)
      .where(eq(userBranchRoles.roleId, t.roleIds.owner))
      .limit(1);
    if (owner === undefined) throw new Error('FIXTURE_OWNER_MISSING');
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
        send_status, send_error, sent_by_user_id, received_at)
      SELECT ${id}, ${t.tenantId}, now(), c.id, c.channel_account_id, 'outbound', 'staff',
        'webchat', 'text', 'goi lai sau', ${uuidv7()}, 'failed', 'temporary', ${owner.userId},
        now()
      FROM conversations c WHERE c.id = ${conversationId}`);
  });
  return id;
}

/** A fresh custom role with exactly `grants`, assigned to nobody. */
export async function addRoleWithGrants(
  t: TenantWorld,
  grants: readonly { permission: Permission; scope: Scope }[],
): Promise<string> {
  const id = uuidv7();
  await withTenant(t.tenantId, async (tx) => {
    await tx.insert(roles).values({
      id,
      tenantId: t.tenantId,
      name: `Vai ${id.slice(-12)}`,
      basedOnRoleId: t.roleIds.sale,
    });
    for (const g of grants) {
      await tx
        .insert(rolePermissions)
        .values({ tenantId: t.tenantId, roleId: id, permissionKey: g.permission, scope: g.scope });
    }
  });
  return id;
}

/** A fresh unassigned custom role. */
export async function addRole(t: TenantWorld): Promise<string> {
  const id = uuidv7();
  await withTenant(t.tenantId, (tx) =>
    tx.insert(roles).values({
      id,
      tenantId: t.tenantId,
      name: `Vai ${id.slice(-12)}`,
      basedOnRoleId: t.roleIds.sale,
    }),
  );
  return id;
}

export async function revokeAllSessions(tenantId: string, userId: string) {
  await withTenant(tenantId, (tx) => revokeUserSessions(tx, userId, 'manager'));
}

export async function buildWorld(
  bindHost: (host: string, tenantId: string) => void,
): Promise<World> {
  const [a, b] = [await tenantWorld('a', bindHost), await tenantWorld('b', bindHost)];
  const actors: Actor[] = [];
  for (const [key, assignments] of ACTOR_PLAN) {
    actors.push({ key, assignments, userId: await addStaff(a, assignments) });
  }
  const revoked = await addStaff(a, [{ loc: 'chain', role: 'sale' }]);
  const disabled = await addStaff(a, [{ loc: 'chain', role: 'sale' }]);
  const disabledToken = (await openSession(a.tenantId, disabled)).token;
  await withTenant(a.tenantId, (tx) =>
    tx
      .update(users)
      .set({ status: 'disabled', disabledAt: new Date() })
      .where(eq(users.id, disabled)),
  );
  const revokedToken = (await openSession(a.tenantId, revoked)).token;
  await revokeAllSessions(a.tenantId, revoked);
  return { a, b, actors, dead: { revoked: revokedToken, disabled: disabledToken } };
}

/** The scope an actor's assignments give for `permission`, as permissions.md §4.2 unions it. */
export interface Coverage {
  readonly holds: boolean;
  readonly all: boolean;
  /** Branch ids reached by a `branch` grant (a chain-wide `branch` grant reaches every branch). */
  readonly branches: ReadonlySet<string>;
}

export function coverageOf(
  matrix: Record<string, (Scope | undefined)[]>,
  t: TenantWorld,
  actor: Actor,
  permission: string,
  custom: Partial<Record<string, Scope>> = CUSTOM_GRANTS,
): Coverage {
  let holds = false;
  let all = false;
  const reached = new Set<string>();
  for (const a of actor.assignments) {
    const scope =
      a.role === 'custom'
        ? custom[permission]
        : matrix[permission]?.[SYSTEM_COLUMNS.indexOf(a.role)];
    if (scope === undefined) continue;
    holds = true;
    if (scope === 'all') all = true;
    if (scope === 'branch') {
      for (const id of a.loc === 'chain' ? [t.q1, t.q3] : [branchOf(t, a.loc)!]) reached.add(id);
    }
  }
  return { holds, all, branches: reached };
}

/** Whether a staff target with the single assignment `loc` is wholly inside `c` (permissions.md
 * §4.3: a chain-wide or unassigned target needs scope `all`). */
export const staffInScope = (c: Coverage, t: TenantWorld, loc: Loc): boolean =>
  c.holds && (c.all || (loc !== 'chain' && c.branches.has(branchOf(t, loc)!)));

/** Whether a branch is covered by any membership of the actor (GET /branches/:id coverage). */
export const branchCovered = (t: TenantWorld, actor: Actor, branchId: string): boolean =>
  actor.assignments.some((a) => a.loc === 'chain' || branchOf(t, a.loc) === branchId);

/** The grants a role gives, from permissions.md §2 (system roles) or CUSTOM_GRANTS. */
export function grantsOfRole(
  matrix: Record<string, (Scope | undefined)[]>,
  role: SystemRoleKey | 'custom',
): RoleGrants {
  if (role === 'custom') {
    return {
      systemKey: null,
      grants: Object.entries(CUSTOM_GRANTS).map(([permission, scope]) => ({ permission, scope })),
    };
  }
  const column = SYSTEM_COLUMNS.indexOf(role);
  return {
    systemKey: role,
    grants: Object.entries(matrix).flatMap(([permission, scopes]) => {
      const scope = scopes[column];
      return scope === undefined ? [] : [{ permission, scope }];
    }),
  };
}

/** An actor's effective permissions computed from permissions.md and the fixture assignments (the
 * shared pure resolver; never read back from the database under test). */
export function effectiveOfActor(
  matrix: Record<string, (Scope | undefined)[]>,
  t: TenantWorld,
  actor: Actor,
): EffectivePermissions {
  return effectivePermissionsOf({
    userStatus: 'active',
    activeBranchIds: [t.q1, t.q3],
    assignments: actor.assignments.map((a) => {
      const role = grantsOfRole(matrix, a.role as SystemRoleKey | 'custom');
      const branch = branchOf(t, a.loc);
      return {
        branch: branch === null ? null : { id: branch, status: 'active' },
        role: { id: t.roleIds[a.role], systemKey: role.systemKey, grants: role.grants },
      };
    }),
  });
}

/** Gives an existing role to a fresh active staff member at `loc`. */
export async function addRoleHolder(t: TenantWorld, roleId: string, loc: Loc): Promise<string> {
  const userId = await addStaff(t, []);
  await withTenant(t.tenantId, (tx) =>
    tx.insert(userBranchRoles).values({
      tenantId: t.tenantId,
      userId,
      branchId: branchOf(t, loc),
      roleId,
    }),
  );
  return userId;
}

/** True when some assignment of `actor` grants `permission` with the narrowest `own` scope. */
export function holdsOwnScope(
  matrix: Record<string, (Scope | undefined)[]>,
  actor: Actor,
  permission: string,
  custom: Partial<Record<string, Scope>> = CUSTOM_GRANTS,
): boolean {
  return actor.assignments.some(
    (a) =>
      (a.role === 'custom'
        ? custom[permission]
        : matrix[permission]?.[SYSTEM_COLUMNS.indexOf(a.role)]) === 'own',
  );
}
