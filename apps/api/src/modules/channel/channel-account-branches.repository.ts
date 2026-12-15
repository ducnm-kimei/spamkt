// channel-account-branches.repository: S15-03b; ADR 0003 M9 (permissions.md, "Kết nối và danh sách
// Zalo"), erd.md §19; CLAUDE.md invariants 1, 2, 3. The `channel.connect` scope of an account is
// its branch list (channel_account_branches, migration 0092): `all` reaches every account, a branch
// scope reaches the accounts linked to at least one of its branches, `assigned` / `own` never match.
// Fail closed (malformed scope, bad user id, empty branch list: FALSE). Every function runs inside
// the caller's withTenant transaction (RLS decides the tenant); values are bound parameters only.
// Lock order of an edit: branch row, then the accounts in ascending id (same as connect / remove).
import { scopeSchema, type Scope } from '@spamkt/shared';
import { and, asc, eq, gt, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import { channelAccountBranches, channelAccounts } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';

const uuid = z.uuid();

/** The parsed scope of `access`, or undefined (fail closed) when it or the user id is malformed. */
function scopeOf(access: ScopeAccess): Scope | undefined {
  if (!uuid.safeParse(access.userId).success) return undefined;
  return scopeSchema.safeParse(access.scope).data;
}

/** The lowercase, distinct branch ids of a branch scope. */
const branchIdsOf = (scope: Scope): string[] => [
  ...new Set(scope.branchIds.map((id) => id.toLowerCase())),
];

/**
 * The `channel.connect` scope predicate on the account `accountId` (a column or an id), always
 * parenthesized. Used in queries on `channel_accounts` (its tenant column is the link's tenant).
 */
export function connectScope(access: ScopeAccess, accountId: SQLWrapper): SQL {
  const scope = scopeOf(access);
  if (scope === undefined) return sql`(false)`;
  if (scope.all) return sql`(true)`;
  const ids = branchIdsOf(scope);
  if (ids.length === 0) return sql`(false)`;
  return sql`(EXISTS (SELECT 1 FROM channel_account_branches l
    WHERE l.tenant_id = ${channelAccounts.tenantId} AND l.channel_account_id = ${accountId}
      AND l.branch_id IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})))`;
}

/** Whether the `channel.connect` scope of `access` covers `branchId` (connect: the branch made). */
export function coversBranch(access: ScopeAccess, branchId: string): boolean {
  const scope = scopeOf(access);
  if (scope === undefined || !uuid.safeParse(branchId).success) return false;
  if (scope.all) return true;
  return branchIdsOf(scope).includes(branchId.toLowerCase());
}

/** Every link row of the account (archived branches included). */
export async function accountLinkCount(tx: Tx, channelAccountId: string): Promise<number> {
  const result = await tx.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM channel_account_branches
    WHERE channel_account_id = ${channelAccountId}
  `);
  return result.rows[0]?.count ?? 0;
}

/** The link rows of the account to branches that are not archived (ADR 0003 M9: >= 1 needed). */
export async function activeBranchLinkCount(tx: Tx, channelAccountId: string): Promise<number> {
  const result = await tx.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM channel_account_branches l
    JOIN branches b ON b.tenant_id = l.tenant_id AND b.id = l.branch_id
    WHERE l.channel_account_id = ${channelAccountId} AND b.status <> 'archived'
  `);
  return result.rows[0]?.count ?? 0;
}

export interface BranchLinkRow {
  readonly channelAccountId: string;
  readonly branchId: string;
  readonly isDefault: boolean;
}
export interface BranchLinksPage {
  readonly items: {
    channelAccountId: string;
    branches: { branchId: string; isDefault: boolean }[];
  }[];
  readonly nextCursor: string | null;
}

/** A page of the active accounts in the caller's scope (ascending id) with all their link rows. */
export async function listBranchLinks(
  tx: Tx,
  access: ScopeAccess,
  { cursor, limit }: { cursor?: string | undefined; limit: number },
): Promise<BranchLinksPage> {
  const accounts = await tx
    .select({ id: channelAccounts.id })
    .from(channelAccounts)
    .where(
      and(
        eq(channelAccounts.lifecycle, 'active'),
        cursor === undefined ? undefined : gt(channelAccounts.id, cursor),
        connectScope(access, channelAccounts.id),
      ),
    )
    .orderBy(asc(channelAccounts.id))
    .limit(limit + 1);
  const ids = accounts.slice(0, limit).map((row) => row.id);
  const nextCursor = accounts.length > limit ? ids.at(-1)! : null;
  if (ids.length === 0) return { items: [], nextCursor };
  const links = await linksOf(tx, ids);
  const items = ids.map((channelAccountId) => ({
    channelAccountId,
    branches: links
      .filter((link) => link.channelAccountId === channelAccountId)
      .map(({ branchId, isDefault }) => ({ branchId, isDefault })),
  }));
  return { items, nextCursor };
}

/** Locks the branch row of the current tenant; undefined when it is missing (or another tenant's). */
export async function lockBranchStatus(tx: Tx, branchId: string): Promise<string | undefined> {
  if (!uuid.safeParse(branchId).success) return undefined;
  const result = await tx.execute<{ status: string }>(sql`
    SELECT status FROM branches
    WHERE tenant_id = current_setting('app.tenant_id')::uuid AND id = ${branchId}
    FOR NO KEY UPDATE
  `);
  return result.rows[0]?.status;
}

/** The link rows of `branchId` whose account is active (ascending account id). */
export async function activeLinksOfBranch(tx: Tx, branchId: string): Promise<BranchLinkRow[]> {
  return tx
    .select({
      channelAccountId: channelAccountBranches.channelAccountId,
      branchId: channelAccountBranches.branchId,
      isDefault: channelAccountBranches.isDefault,
    })
    .from(channelAccountBranches)
    .innerJoin(
      channelAccounts,
      and(
        eq(channelAccounts.tenantId, channelAccountBranches.tenantId),
        eq(channelAccounts.id, channelAccountBranches.channelAccountId),
      ),
    )
    .where(
      and(eq(channelAccountBranches.branchId, branchId), eq(channelAccounts.lifecycle, 'active')),
    )
    .orderBy(asc(channelAccountBranches.channelAccountId));
}

/** Locks the active accounts among `ids` in ascending id order; returns their ids. */
export async function lockActiveAccounts(tx: Tx, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: channelAccounts.id })
    .from(channelAccounts)
    .where(and(inArray(channelAccounts.id, [...ids]), eq(channelAccounts.lifecycle, 'active')))
    .orderBy(asc(channelAccounts.id))
    .for('no key update');
  return rows.map((row) => row.id);
}

/** Every link row of the accounts `ids` (ascending account id, then branch id). */
export async function linksOf(tx: Tx, ids: readonly string[]): Promise<BranchLinkRow[]> {
  if (ids.length === 0) return [];
  return tx
    .select({
      channelAccountId: channelAccountBranches.channelAccountId,
      branchId: channelAccountBranches.branchId,
      isDefault: channelAccountBranches.isDefault,
    })
    .from(channelAccountBranches)
    .where(inArray(channelAccountBranches.channelAccountId, [...ids]))
    .orderBy(asc(channelAccountBranches.channelAccountId), asc(channelAccountBranches.branchId));
}

/** Deletes the links of `accountIds` to `branchId`. */
export async function deleteLinks(
  tx: Tx,
  branchId: string,
  accountIds: readonly string[],
): Promise<void> {
  if (accountIds.length === 0) return;
  await tx
    .delete(channelAccountBranches)
    .where(
      and(
        eq(channelAccountBranches.branchId, branchId),
        inArray(channelAccountBranches.channelAccountId, [...accountIds]),
      ),
    );
}

/** Links `accountIds` to `branchId` (never the default; setBranchDefault sets it). */
export async function insertLinks(
  tx: Tx,
  input: { tenantId: string; branchId: string; accountIds: readonly string[]; createdBy: string },
): Promise<void> {
  if (input.accountIds.length === 0) return;
  await tx.insert(channelAccountBranches).values(
    input.accountIds.map((channelAccountId) => ({
      tenantId: input.tenantId,
      channelAccountId,
      branchId: input.branchId,
      createdBy: input.createdBy,
    })),
  );
}

/**
 * Makes `accountId` the default of `branchId` (null: none). Other defaults are cleared FIRST, so
 * the partial unique index (one default per branch) never sees two.
 */
export async function setBranchDefault(
  tx: Tx,
  branchId: string,
  accountId: string | null,
): Promise<void> {
  await tx.execute(sql`
    UPDATE channel_account_branches SET is_default = false, updated_at = now()
    WHERE branch_id = ${branchId} AND is_default
      ${accountId === null ? sql`` : sql`AND channel_account_id <> ${accountId}`}
  `);
  if (accountId === null) return;
  await tx.execute(sql`
    UPDATE channel_account_branches SET is_default = true, updated_at = now()
    WHERE branch_id = ${branchId} AND channel_account_id = ${accountId} AND NOT is_default
  `);
}
