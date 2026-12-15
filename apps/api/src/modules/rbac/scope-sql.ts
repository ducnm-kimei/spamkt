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
//   the resource's branch over the whole union (all, branch set, assigned, own), so it can only
//   narrow. Records without a branch (branch column NULL) never match a branch filter.
// - A resource's branch is either a column (`branchId`) or a membership predicate (`branchIn`,
//   S15-04a: a conversation or Zalo account belongs to every branch of the account's branch list,
//   ADR 0003 M4). `branchIn` wins when both are given; it only ever receives a non-empty list of
//   lowercase UUIDs (scope branch ids, or the checked UI filter), never an empty one.
// - A Scope is validated ONCE where permissions load: PermissionGuard hands a verifiedScope()
//   (parsed, deeply frozen, remembered); any other Scope is parsed again here (fail closed).
// - The UI branch filter is checked at the request boundary (parseBranchFilter(req.query): 400,
//   at most BRANCH_FILTER_MAX_IDS distinct ids, any other form of the key such as `branchIds[]`
//   refused); "all branches" is undefined there, never an empty list.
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
 * resource with neither `branchId` nor `branchIn` cannot be reached through a branch scope or a
 * branch filter.
 */
export interface ScopedResource {
  /** The record's branch column (scope `branch`, UI branch filter). */
  readonly branchId?: SQLWrapper;
  /**
   * Branch membership when the branch is not one column (S15-04a): the record belongs to any of
   * `branchIds` (a non-empty list of lowercase UUIDs; bind them). Wins over `branchId`.
   */
  readonly branchIn?: (branchIds: readonly string[]) => SQL;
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
  if (scope.branchIds.length > 0) {
    if (resource.branchIn !== undefined) parts.push(resource.branchIn(scope.branchIds));
    else if (resource.branchId !== undefined)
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

const verified = new WeakSet<object>();

/** `scope` checked once (scopeSchema.parse: throws when malformed) and deeply frozen, so it cannot
 * change after the check; scopePredicate then uses it without parsing it again. */
export function verifiedScope(scope: Scope): Scope {
  const parsed = scopeSchema.parse(scope);
  const frozen = Object.freeze({ ...parsed, branchIds: Object.freeze([...parsed.branchIds]) });
  verified.add(frozen);
  return frozen as Scope;
}

/** At most this many distinct branch ids in one UI branch filter. */
export const BRANCH_FILTER_MAX_IDS = 50;
/** The `code` of a malformed UI branch filter (400). */
export const INVALID_BRANCH_FILTER = 'INVALID_BRANCH_FILTER';

/**
 * The UI branch filter of a request, checked at the boundary from the parsed query (`key`: one id,
 * comma-separated ids, or repeated values). Absent or exactly `all`: undefined (no filter, all
 * branches in scope). Otherwise sorted, distinct, lowercase UUIDs. 400 INVALID_BRANCH_FILTER for
 * an empty item, a non-UUID, `all` mixed with ids, a non-string, more than BRANCH_FILTER_MAX_IDS
 * distinct ids (counted before an id is validated), or the key in any other form (`branchIds[]`,
 * `branchIds[0]`: never silently ignored as "all branches").
 */
export function parseBranchFilter(
  query: Readonly<Record<string, unknown>>,
  key = 'branchIds',
): readonly string[] | undefined {
  const invalid = () => new AppException(400, INVALID_BRANCH_FILTER);
  if (Object.keys(query).some((name) => name !== key && name.startsWith(`${key}[`))) {
    throw invalid();
  }
  const raw = query[key];
  if (raw === undefined || raw === 'all') return undefined;
  const values: unknown[] = Array.isArray(raw) ? raw : [raw];
  if (values.length === 0) throw invalid();
  const ids = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') throw invalid();
    for (const item of value.split(',')) {
      const id = item.trim().toLowerCase();
      if (ids.has(id)) continue;
      if (ids.size === BRANCH_FILTER_MAX_IDS || !uuid.safeParse(id).success) throw invalid();
      ids.add(id);
    }
  }
  return [...ids].sort();
}

/** The UI branch filter as an AND term (TRUE when absent, FALSE when unusable). */
function branchFilterOf(resource: ScopedResource, filter: readonly string[] | undefined): SQL {
  if (filter === undefined) return TRUE;
  const { branchIn, branchId } = resource;
  if (branchIn === undefined && branchId === undefined) return FALSE;
  if (filter.length === 0 || !filter.every((id) => uuid.safeParse(id).success)) return FALSE;
  const ids = [...new Set(filter)];
  if (branchIn !== undefined) return branchIn(ids);
  return branchId === undefined ? FALSE : inArray(branchId, ids);
}

/** The scope predicate of `access` on `resource` (see the header), always parenthesized. */
export function scopePredicate(resource: ScopedResource, access: ScopeAccess): SQL {
  const { scope: given } = access;
  const scope = verified.has(given as object) ? given : scopeSchema.safeParse(given).data;
  if (scope === undefined || !uuid.safeParse(access.userId).success) return sql`(${FALSE})`;
  const union = unionOf(resource, scope, access.userId);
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
  const resourceFilters = filters.flatMap((filter) =>
    filter === undefined ? [] : [sql`(${filter})`],
  );
  return and(...resourceFilters, scopePredicate(resource, access))!;
}

/** The single 404 for "missing", "outside the scope" and "another tenant's" (permissions.md §5). */
export const scopedNotFound = () => new AppException(404, API_ERROR_CODES.NOT_FOUND);

/** The first row of a scoped detail or update, or the scoped 404 when there is none. */
export function foundInScope<T>(rows: readonly T[]): T {
  if (rows.length === 0) throw scopedNotFound();
  return rows[0]!;
}
