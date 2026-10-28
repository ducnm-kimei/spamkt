// Repository scope predicates (S1-08e; docs/plan/permissions.md §4.2, §5; CLAUDE.md invariant 2).
// A repository turns the caller's Scope of one permission (S1-08a, an OR-union) into ONE SQL
// condition and ANDs it with its own filters, inside withTenant (RLS still applies underneath):
//
//   const where = scopedWhere(CONVERSATIONS, access, eq(conversations.id, id));
//   foundInScope(await tx.select().from(conversations).where(where).limit(1));
//
// Rules this file guarantees:
// - The union is always one parenthesized term, ANDed with the resource's filters: an `OR` part
//   can never escape them ("filter AND (a OR b)", never "filter AND a OR b").
// - Fail closed: a missing, malformed or non-canonical Scope, an invalid user id, a scope part the
//   resource cannot express (no column for it), an empty or malformed UI branch filter: FALSE,
//   never TRUE and never an error that a caller could mistake for "no filter".
// - `assigned` / `own` are relative to the authenticated user (access.userId), at any branch.
// - The UI branch selector (owner decision on #232) is NOT a scope part: it is a separate AND on
//   the resource's branch column over the whole union (all, branch set, assigned, own), so it can
//   only narrow. Records without a branch (branch column NULL) never match a branch filter.
// - Values are bound as parameters only (drizzle placeholders), never spliced into SQL text.
// - Detail, list, count and update use the same predicate; a record outside the scope, missing or
//   of another tenant (RLS) is the same 404 NOT_FOUND (foundInScope / scopedNotFound).
import { API_ERROR_CODES, type Scope, scopeSchema } from '@spamkt/shared';
import { and, eq, inArray, type SQL, sql, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import { AppException } from '../../platform/errors/problem.filter.js';

const uuid = z.uuid();
const FALSE = sql`false`;
const TRUE = sql`true`;

/**
 * How one resource expresses each scope part. An omitted part matches nothing (fail closed): a
 * resource without `branchId` cannot be reached through a branch scope or a branch filter.
 */
export interface ScopedResource {
  /** The record's branch column (scope `branch`, UI branch filter). */
  readonly branchId?: SQLWrapper;
  /** Scope `assigned`: the assignee column, or a condition built from the user id (bind it). */
  readonly assignedTo?: SQLWrapper | ((userId: string) => SQL);
  /** Scope `own`: the column holding the user the record belongs to. */
  readonly ownedBy?: SQLWrapper;
}

/** Who asks and with which Scope of the permission at hand. */
export interface ScopeAccess {
  /** The authenticated user (principal), never a request parameter. */
  readonly userId: string;
  /** scopeOf(effective, permission); undefined (no grant) matches nothing. */
  readonly scope: Scope | undefined;
  /** UI branch selector: undefined = no filter; otherwise an AND on the branch column. */
  readonly branchFilter?: readonly string[] | undefined;
}

/** The OR-union of the scope's parts as one parenthesized term (FALSE when nothing applies). */
function unionOf(resource: ScopedResource, scope: Scope, userId: string): SQL {
  if (scope.all) return TRUE;
  const parts: SQL[] = [];
  if (scope.branchIds.length > 0 && resource.branchId !== undefined) {
    parts.push(inArray(resource.branchId, scope.branchIds));
  }
  if (scope.assigned && resource.assignedTo !== undefined) {
    const { assignedTo } = resource;
    parts.push(typeof assignedTo === 'function' ? assignedTo(userId) : eq(assignedTo, userId));
  }
  if (scope.own && resource.ownedBy !== undefined) parts.push(eq(resource.ownedBy, userId));
  // Each part parenthesized: a caller's `assignedTo` condition may itself contain OR.
  const terms = parts.map((part) => sql`(${part})`);
  return terms.length === 0 ? FALSE : sql`(${sql.join(terms, sql` OR `)})`;
}

/** The UI branch filter as an AND term (TRUE when absent, FALSE when unusable). */
function branchFilterOf(resource: ScopedResource, filter: readonly string[] | undefined): SQL {
  if (filter === undefined) return TRUE;
  if (resource.branchId === undefined || filter.length === 0) return FALSE;
  if (!filter.every((id) => uuid.safeParse(id).success)) return FALSE;
  return inArray(resource.branchId, [...new Set(filter)]);
}

/** The scope predicate of `access` on `resource` (see the header), always parenthesized. */
export function scopePredicate(resource: ScopedResource, access: ScopeAccess): SQL {
  const scope = scopeSchema.safeParse(access.scope);
  if (!scope.success || !uuid.safeParse(access.userId).success) return sql`(${FALSE})`;
  const union = unionOf(resource, scope.data, access.userId);
  return sql`(${union} AND ${branchFilterOf(resource, access.branchFilter)})`;
}

/**
 * The resource's own filters AND the scope predicate: what every scoped query uses as WHERE. Each
 * filter is parenthesized too (drizzle's and() joins its operands bare), so a raw `a OR b` filter
 * cannot absorb the predicate either.
 */
export function scopedWhere(
  resource: ScopedResource,
  access: ScopeAccess,
  ...filters: (SQL | undefined)[]
): SQL {
  const own = filters.flatMap((filter) => (filter === undefined ? [] : [sql`(${filter})`]));
  return and(...own, scopePredicate(resource, access))!;
}

/** The single 404 for "missing", "outside the scope" and "another tenant's" (permissions.md §5). */
export const scopedNotFound = () => new AppException(404, API_ERROR_CODES.NOT_FOUND);

/** The first row of a scoped detail or update, or the scoped 404 when there is none. */
export function foundInScope<T>(rows: readonly T[]): T {
  if (rows.length === 0) throw scopedNotFound();
  return rows[0]!;
}
