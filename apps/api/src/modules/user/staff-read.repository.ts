// Scoped staff reads (S1-13b; permissions.md §4.2 rule 3, §5; CLAUDE.md invariants 2, 7). `users` has
// no branch column, so visibility is carried by ASSIGNMENTS (user_branch_roles): a staff member is
// visible when the reader's `user.manage` scope is `all`, or at least one of their assignments is
// covered (scopePredicate on the assignment's branch) at an ACTIVE branch. A chain-wide assignment,
// an archived-branch one, or a user without assignments is visible to `all` only. For READ, partial
// coverage is enough (account-wide operations need every assignment: authorizeAccountAccess).
// Scope parts the resource cannot express (assigned, own) match nothing: fail closed.
//
// List rows, total and detail share ONE user predicate (`userWhere`), so the total is exactly the
// rows without the cursor. branchId/roleId filters live inside the same EXISTS as the visibility,
// i.e. they match visible assignments only and can never reveal a hidden one. Memberships outside
// the scope are not returned (names and ids stay in SQL's `visible` flag); only a boolean says some
// exist. Runs in the caller's withTenant transaction (RLS); every join is tenant-matched. Selects
// no credential, session or token column.
import {
  type Scope,
  type Staff,
  type StaffListQuery,
  type StaffMembership,
  normalizePhone,
  SYSTEM_ROLE_KEYS,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { userBranchRoles } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { type ScopeAccess, scopePredicate } from '../rbac/scope-sql.js';

const ASSIGNMENT = { branchId: userBranchRoles.branchId };
const uuid = z.uuid();

export interface StaffReadFilter {
  q?: string | undefined;
  status?: StaffListQuery['status'] | undefined;
  branchId?: string | undefined;
  roleId?: string | undefined;
}

/** The assignment (user_branch_roles, LEFT JOIN branches b) is inside the reader's SCOPE. The UI
 * branch selector (branchFilter) is not part of the scope: it never changes what is visible. */
function scopeVisible(access: ScopeAccess): SQL {
  const all = access.scope?.all === true ? sql`true` : sql`false`;
  const scoped: ScopeAccess = { userId: access.userId, scope: access.scope };
  return sql`(coalesce(${scopePredicate(ASSIGNMENT, scoped)}, false)
    AND (${all} OR user_branch_roles.branch_id IS NULL OR b.status = 'active'))`;
}

const assignmentsOf = () => sql`
  SELECT 1 FROM user_branch_roles
    LEFT JOIN branches b ON b.tenant_id = user_branch_roles.tenant_id
                        AND b.id = user_branch_roles.branch_id
   WHERE user_branch_roles.tenant_id = users.tenant_id AND user_branch_roles.user_id = users.id`;

/** The selector as an extra AND on the assignment (list rows only). */
function listNarrowing(access: ScopeAccess): SQL | undefined {
  const filter = access.branchFilter;
  if (filter === undefined) return undefined;
  if (filter.length === 0 || !filter.every((id) => uuid.safeParse(id).success)) return sql`false`;
  const ids = sql.join(
    filter.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`user_branch_roles.branch_id IN (${ids})`;
}

/** The one predicate of list rows and total (without cursor); `narrow` false = scope only (detail). */
function userWhere(access: ScopeAccess, f: StaffReadFilter, narrow = true): SQL {
  const scope: Scope | undefined = access.scope;
  if (scope === undefined || !uuid.safeParse(access.userId).success) return sql`false`;
  const terms: SQL[] = [];
  const onAssignment: SQL[] = [];
  const narrowing = narrow ? listNarrowing(access) : undefined;
  if (narrowing !== undefined) onAssignment.push(narrowing);
  if (f.branchId !== undefined) {
    onAssignment.push(sql`user_branch_roles.branch_id = ${f.branchId}::uuid`);
  }
  if (f.roleId !== undefined) onAssignment.push(sql`user_branch_roles.role_id = ${f.roleId}::uuid`);
  // `all` without an assignment filter sees every user, even one without assignments.
  if (!(scope.all && onAssignment.length === 0)) {
    terms.push(
      sql`EXISTS (${assignmentsOf()} AND ${scopeVisible(access)}${
        onAssignment.length > 0 ? sql` AND ${sql.join(onAssignment, sql` AND `)}` : sql``
      })`,
    );
  }
  if (f.status !== undefined) terms.push(sql`users.status = ${f.status}`);
  if (f.q !== undefined && f.q !== '') {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const e164 = normalizePhone(f.q);
    const byPhone = e164 === undefined ? sql`` : sql` OR users.phone_e164 = ${e164}`;
    terms.push(
      sql`(users.full_name ILIKE ${like} OR users.phone_e164 ILIKE ${like} OR users.email ILIKE ${like}${byPhone})`,
    );
  }
  return terms.length === 0 ? sql`true` : sql`(${sql.join(terms, sql` AND `)})`;
}

const userRow = z.object({
  id: z.string(),
  fullName: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  status: z.enum(['invited', 'active', 'disabled']),
  lastLoginAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
});
const membershipRow = z.object({
  userId: z.string(),
  visible: z.boolean(),
  branchId: z.string().nullable(),
  branchName: z.string().nullable(),
  roleId: z.string(),
  roleName: z.string(),
  systemKey: z.string().nullable(), // unknown keys must not fail the page
});

const knownKey = (key: string | null): StaffMembership['role']['systemKey'] =>
  SYSTEM_ROLE_KEYS.find((k) => k === key) ?? null;

async function projectRows(
  tx: Tx,
  access: ScopeAccess,
  rows: z.infer<typeof userRow>[],
): Promise<Staff[]> {
  if (rows.length === 0) return [];
  const ids = sql.join(
    rows.map((r) => sql`${r.id}::uuid`),
    sql`, `,
  );
  const { rows: raw } = await tx.execute(sql`
    SELECT user_branch_roles.user_id::text AS "userId",
           ${scopeVisible(access)} AS "visible",
           user_branch_roles.branch_id::text AS "branchId", b.name AS "branchName",
           r.id::text AS "roleId", r.name AS "roleName", r.system_key AS "systemKey"
      FROM user_branch_roles
      JOIN roles r ON r.tenant_id = user_branch_roles.tenant_id AND r.id = user_branch_roles.role_id
      LEFT JOIN branches b ON b.tenant_id = user_branch_roles.tenant_id
                          AND b.id = user_branch_roles.branch_id
     WHERE user_branch_roles.user_id IN (${ids})
     ORDER BY user_branch_roles.branch_id NULLS FIRST, r.id`);
  const memberships = z.array(membershipRow).parse(raw);
  return rows.map((u) => {
    const mine = memberships.filter((m) => m.userId === u.id);
    const visible: StaffMembership[] = mine
      .filter((m) => m.visible)
      .map((m) => ({
        branch: m.branchId === null ? null : { id: m.branchId, name: m.branchName ?? '' },
        role: { id: m.roleId, name: m.roleName, systemKey: knownKey(m.systemKey) },
      }));
    return {
      id: u.id,
      fullName: u.fullName,
      phone: u.phone,
      email: u.email,
      status: u.status,
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      createdAt: u.createdAt.toISOString(),
      memberships: visible,
      hasHiddenMemberships: mine.some((m) => !m.visible),
    };
  });
}

const USER_COLUMNS = sql`users.id::text AS "id", users.full_name AS "fullName",
  users.phone_e164 AS "phone", users.email AS "email", users.status AS "status",
  users.last_login_at AS "lastLoginAt", users.created_at AS "createdAt"`;

export async function listStaff(
  tx: Tx,
  access: ScopeAccess,
  query: StaffListQuery,
): Promise<{ items: Staff[]; nextCursor: string | null; total: number }> {
  const where = userWhere(access, query);
  const total = await tx.execute(sql`SELECT count(*)::int AS n FROM users WHERE ${where}`);
  // A cursor is only an id boundary; a malformed one yields an empty page, never an error body.
  if (query.cursor !== undefined && !uuid.safeParse(query.cursor).success) {
    return { items: [], nextCursor: null, total: Number(total.rows[0]!.n) };
  }
  const after = query.cursor === undefined ? sql`true` : sql`users.id < ${query.cursor}::uuid`;
  const { rows } = await tx.execute(sql`
    SELECT ${USER_COLUMNS} FROM users WHERE ${where} AND ${after}
     ORDER BY users.id DESC LIMIT ${query.limit + 1}`);
  const page = z.array(userRow).parse(rows);
  const head = page.slice(0, query.limit);
  const items = await projectRows(tx, access, head);
  return {
    items,
    nextCursor: page.length > query.limit ? head[head.length - 1]!.id : null,
    total: Number(total.rows[0]!.n),
  };
}

/** One staff member when visible to the reader, else undefined (the caller's 404). */
export async function findStaff(
  tx: Tx,
  access: ScopeAccess,
  id: string,
): Promise<Staff | undefined> {
  if (!uuid.safeParse(id).success) return undefined;
  const { rows } = await tx.execute(sql`
    SELECT ${USER_COLUMNS} FROM users WHERE users.id = ${id}::uuid AND ${userWhere(access, {}, false)}`);
  return (await projectRows(tx, access, z.array(userRow).parse(rows)))[0];
}
