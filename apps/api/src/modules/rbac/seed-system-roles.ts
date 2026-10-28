// System roles of a tenant (S1-05e; docs/plan/permissions.md §2, erd.md §4; CLAUDE.md invariants
// 1-3). seedSystemRoles(tx, tenantId) runs INSIDE the caller's withTenant transaction (spa_app,
// RLS on): it never opens a connection, a transaction or a savepoint, so the roles and grants
// commit or roll back with the caller's other work (the dev seed's branches and keys). tenantId
// must be the transaction's app.tenant_id (SYSTEM_ROLES_CONTEXT_MISMATCH otherwise).
//
// Insert-and-verify, never update: the five system roles and their grants are copied verbatim from
// SYSTEM_ROLE_TEMPLATES (@spamkt/shared) the first time; later calls only check that the stored
// names and grants still equal the templates and return the existing ids. Owner grants are
// permanent and can only be inserted by the transaction that inserted the owner role (migration
// 0015, xmin check), so the owner role and its grants are written here at the top level of the
// caller's transaction (no savepoint), and a rerun never tries to add an owner grant. A tenant with
// drifted, partial or renamed system roles fails with a stable code and is left unchanged (no
// repair here). Same-tenant calls are serialized by the tenant's RBAC revision row
// (lockRbacRevision, taken first per the lock order of migrations 0021 / 0022) and then a
// transaction-scoped advisory lock (ADVISORY_LOCK_NAMESPACE.SYSTEM_ROLES), so concurrent first runs
// cannot both insert: the second waits, then verifies. Errors carry a fixed message and at most the SQLSTATE: never SQL, ids,
// names or the driver error.
//
// TODO(S1-16, #197): provision_tenant (SQL, SECURITY DEFINER) must take its grants from these same
// templates (generated, or checked by a test against SYSTEM_ROLE_TEMPLATES), never a hand copy.
import { SYSTEM_ROLE_KEYS, SYSTEM_ROLE_TEMPLATES, type SystemRoleKey } from '@spamkt/shared';
import { eq, isNotNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { rolePermissions, roles, tenants } from '../../db/schema/index.js';
import {
  ADVISORY_LOCK_NAMESPACE,
  DbAccessError,
  sqlStateOf,
  tenantIdSchema,
  type Tx,
} from '../../platform/db/index.js';
import { lockRbacRevision } from './revision-lock.js';

const SEED_ROLES_ERRORS = {
  SYSTEM_ROLES_CONTEXT_MISMATCH: 'the tenant id does not match the tenant of the transaction',
  SYSTEM_ROLES_TENANT_MISSING: 'the tenant of the transaction does not exist',
  SYSTEM_ROLES_DRIFT: 'the stored system roles differ from the templates; left unchanged',
  // 23505 on the first insert: a custom role already holds a template name (case-insensitive).
  SYSTEM_ROLES_CONFLICT: 'an existing role conflicts with a system role name; nothing inserted',
  SYSTEM_ROLES_DB_FAILED: 'a system role query failed',
} as const;
const UNIQUE_VIOLATION = '23505';

/** Stable code, fixed message, optional SQLSTATE: no tenant id, role name or permission in it. */
export class SeedSystemRolesError extends Error {
  override readonly name = 'SeedSystemRolesError';
  constructor(
    readonly code: keyof typeof SEED_ROLES_ERRORS,
    readonly sqlState?: string,
  ) {
    super(SEED_ROLES_ERRORS[code]);
  }
}

export type SystemRoleIds = Readonly<Record<SystemRoleKey, string>>;

/** Runs one query and maps its failure: withTenant's own errors pass, the rest get a code. */
async function query<T>(run: () => PromiseLike<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DbAccessError || error instanceof SeedSystemRolesError) throw error;
    const cause = (error as { cause?: unknown } | undefined)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    const state = sqlStateOf(error);
    throw new SeedSystemRolesError(
      state === UNIQUE_VIOLATION ? 'SYSTEM_ROLES_CONFLICT' : 'SYSTEM_ROLES_DB_FAILED',
      state,
    );
  }
}

/** `key=scope` lines, sorted, for an exact comparison. */
const grantLines = (grants: Iterable<readonly [string, string]>) =>
  [...grants].map(([key, scope]) => `${key}=${scope}`).sort();

/**
 * Ensures tenant `tenantId` has exactly the five system roles of SYSTEM_ROLE_TEMPLATES (keys,
 * names and grants), inside the caller's transaction `tx` (withTenant(tenantId)). Returns their ids
 * by system key. Throws SeedSystemRolesError (see SEED_ROLES_ERRORS for the codes).
 */
export async function seedSystemRoles(tx: Tx, tenantId: string): Promise<SystemRoleIds> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new SeedSystemRolesError('SYSTEM_ROLES_CONTEXT_MISMATCH');
  const id = parsed.data.toLowerCase();
  // current_setting without missing_ok: no tenant context fails instead of passing.
  const { rows: context } = await query(() =>
    tx.execute<{ same: boolean }>(
      sql`SELECT current_setting('app.tenant_id')::uuid = ${id}::uuid AS same`,
    ),
  );
  if (context[0]?.same !== true) throw new SeedSystemRolesError('SYSTEM_ROLES_CONTEXT_MISMATCH');
  const { rows: found } = await query(() =>
    tx.execute<{ found: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM ${tenants} WHERE ${tenants.id} = ${id}::uuid) AS found`,
    ),
  );
  if (found[0]?.found !== true) throw new SeedSystemRolesError('SYSTEM_ROLES_TENANT_MISSING');
  // Lock order (migrations 0021 / 0022, #244): the tenant's RBAC revision row before any other lock.
  await query(() => lockRbacRevision(tx));
  await query(() =>
    tx.execute(
      sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE.SYSTEM_ROLES}::int4, hashtext(${id}))`,
    ),
  );

  const existing = await query(() =>
    tx
      .select({ id: roles.id, systemKey: roles.systemKey, name: roles.name })
      .from(roles)
      .where(isNotNull(roles.systemKey)),
  );
  if (existing.length === 0) return insertAll(tx, id);

  const byKey = new Map(existing.map((r) => [r.systemKey!, r]));
  if (
    existing.length !== SYSTEM_ROLE_KEYS.length ||
    SYSTEM_ROLE_KEYS.some((k) => byKey.get(k)?.name !== SYSTEM_ROLE_TEMPLATES[k].name)
  ) {
    throw new SeedSystemRolesError('SYSTEM_ROLES_DRIFT');
  }
  const stored = await query(() =>
    tx
      .select({
        roleId: rolePermissions.roleId,
        key: rolePermissions.permissionKey,
        scope: rolePermissions.scope,
      })
      .from(rolePermissions)
      .innerJoin(roles, eq(roles.id, rolePermissions.roleId))
      .where(isNotNull(roles.systemKey)),
  );
  const grantsOf = new Map<string, [string, string][]>();
  for (const g of stored) {
    const list = grantsOf.get(g.roleId) ?? [];
    list.push([g.key, g.scope]);
    grantsOf.set(g.roleId, list);
  }
  for (const key of SYSTEM_ROLE_KEYS) {
    const actual = grantLines(grantsOf.get(byKey.get(key)!.id) ?? []).join('\n');
    const expected = grantLines(Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants)).join('\n');
    if (actual !== expected) throw new SeedSystemRolesError('SYSTEM_ROLES_DRIFT');
  }
  return Object.fromEntries(SYSTEM_ROLE_KEYS.map((k) => [k, byKey.get(k)!.id])) as SystemRoleIds;
}

/** First run: every role in one statement, then every grant in one statement (owner included). */
async function insertAll(tx: Tx, tenantId: string): Promise<SystemRoleIds> {
  const ids = Object.fromEntries(SYSTEM_ROLE_KEYS.map((k) => [k, uuidv7()])) as Record<
    SystemRoleKey,
    string
  >;
  await query(() =>
    tx.insert(roles).values(
      SYSTEM_ROLE_KEYS.map((key) => ({
        id: ids[key],
        tenantId,
        name: SYSTEM_ROLE_TEMPLATES[key].name,
        systemKey: key,
        isSystem: true,
      })),
    ),
  );
  await query(() =>
    tx.insert(rolePermissions).values(
      SYSTEM_ROLE_KEYS.flatMap((key) =>
        Object.entries(SYSTEM_ROLE_TEMPLATES[key].grants).map(([permissionKey, scope]) => ({
          tenantId,
          roleId: ids[key],
          permissionKey,
          scope: scope as (typeof rolePermissions.$inferInsert)['scope'],
        })),
      ),
    ),
  );
  return ids;
}
