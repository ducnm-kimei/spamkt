// S2-12: every function runs inside the caller's withTenant; RLS decides the tenant.
// Server scope is applied through scopedWhere before pagination.
import {
  CHANNEL_HEALTH_LIST_MAX_LIMIT,
  channelAvailabilityOf,
  channelHealthListSchema,
  channelStatusListSchema,
  effectivePermissionsOf,
  isProbeUnconfirmed,
  scopeOf,
  type ChannelHealthList,
  type ChannelStatusList,
  type Scope,
  type SessionState,
} from '@spamkt/shared';
import { and, asc, eq, gt, type SQL, sql, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import { branches, channelAccounts } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { loadPermissionInputs } from '../rbac/permissions.repository.js';
import {
  scopedWhere,
  verifiedScope,
  type ScopedResource,
  type ScopeAccess,
} from '../rbac/scope-sql.js';

// S15-04a (ADR 0003 M4): an account belongs to every branch of its branch list
// (channel_account_branches), never to channel_accounts.branch_id (the creating branch, M3). Read
// on every query, no cache: removing a link applies to the next query. Under the caller's
// withTenant; the explicit tenant condition only keeps the subquery on the tenant's index.

/** `account` (an account id expression) is linked to one of `branchIds` (bound parameters). */
export function accountInBranches(account: SQLWrapper, branchIds: readonly string[]): SQL {
  const ids = sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`((${account}) IN (SELECT cab.channel_account_id FROM channel_account_branches cab
    WHERE cab.tenant_id = current_setting('app.tenant_id')::uuid AND cab.branch_id IN (${ids}))) IS TRUE`;
}

/** The branch ids (text, sorted) of `account`'s branch list, as an SQL array. */
export function accountBranchIdsSql(account: SQLWrapper): SQL {
  return sql`ARRAY(SELECT cab.branch_id::text FROM channel_account_branches cab
    WHERE cab.tenant_id = current_setting('app.tenant_id')::uuid
      AND cab.channel_account_id = ${account} ORDER BY 1)`;
}

/** `user` holds a role chain-wide or at one of `account`'s branches. */
export function staffAtAccountBranches(user: SQLWrapper, account: SQLWrapper): SQL {
  return sql`EXISTS (SELECT 1 FROM user_branch_roles r
    WHERE r.tenant_id = current_setting('app.tenant_id')::uuid AND r.user_id = ${user}
      AND (r.branch_id IS NULL OR r.branch_id IN (SELECT cab.branch_id FROM channel_account_branches cab
        WHERE cab.tenant_id = r.tenant_id AND cab.channel_account_id = ${account})))`;
}

// No assignment or ownership column: those scope parts match nothing.
export const CHANNEL_ACCOUNT_RESOURCE: ScopedResource = {
  branchIn: (ids) => accountInBranches(channelAccounts.id, ids),
};
type ListOptions = { cursor?: string; limit: number; asOf: Date };

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > CHANNEL_HEALTH_LIST_MAX_LIMIT) {
    throw new RangeError(
      `Channel health limit must be an integer from 1 to ${CHANNEL_HEALTH_LIST_MAX_LIMIT}`,
    );
  }
}

export async function listChannelHealth(
  tx: Tx,
  access: ScopeAccess,
  { cursor, limit, asOf }: ListOptions,
): Promise<ChannelHealthList> {
  assertLimit(limit);
  // Gateway instants and the caller's clock can differ slightly at window boundaries.
  const rows = await tx
    .select({
      id: channelAccounts.id,
      branchId: channelAccounts.branchId,
      displayName: channelAccounts.displayName,
      sessionState: channelAccounts.sessionState,
      statusReason: channelAccounts.statusReason,
      statusChangedAt: channelAccounts.statusChangedAt,
      lastEventAt: channelAccounts.lastEventAt,
      lastProbeAt: channelAccounts.lastProbeAt,
      lastConnectedAt: channelAccounts.lastConnectedAt,
      branchName: branches.name,
      drops24h: sql<number>`(SELECT count(*)::int FROM channel_account_status_events e
        WHERE e.tenant_id = ${channelAccounts.tenantId} AND e.channel_account_id = ${channelAccounts.id}
          AND e.from_state = 'connected' AND e.to_state <> 'connected'
          AND e.at > ${asOf.toISOString()}::timestamptz - interval '24 hours'
          AND e.at <= ${asOf.toISOString()}::timestamptz)`.mapWith(Number),
    })
    .from(channelAccounts)
    .innerJoin(
      branches,
      and(
        eq(branches.tenantId, channelAccounts.tenantId),
        eq(branches.id, channelAccounts.branchId),
      ),
    )
    .where(
      scopedWhere(
        CHANNEL_ACCOUNT_RESOURCE,
        access,
        eq(channelAccounts.lifecycle, 'active'),
        cursor ? gt(channelAccounts.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(channelAccounts.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map((row) => ({
    ...row,
    statusChangedAt: row.statusChangedAt.toISOString(),
    lastEventAt: row.lastEventAt?.toISOString() ?? null,
    lastProbeAt: row.lastProbeAt?.toISOString() ?? null,
    lastConnectedAt: row.lastConnectedAt?.toISOString() ?? null,
    unconfirmed: isProbeUnconfirmed(row, asOf),
  }));
  return channelHealthListSchema.parse({
    items,
    nextCursor: rows.length > limit ? items.at(-1)!.id : null,
    asOf: asOf.toISOString(),
  });
}

export async function listChannelStatus(
  tx: Tx,
  access: ScopeAccess,
  { cursor, limit, asOf }: ListOptions,
): Promise<ChannelStatusList> {
  assertLimit(limit);
  const rows = await tx
    .select({
      id: channelAccounts.id,
      branchId: channelAccounts.branchId,
      sessionState: channelAccounts.sessionState,
      statusChangedAt: channelAccounts.statusChangedAt,
      lastProbeAt: channelAccounts.lastProbeAt,
      branchName: branches.name,
    })
    .from(channelAccounts)
    .innerJoin(
      branches,
      and(
        eq(branches.tenantId, channelAccounts.tenantId),
        eq(branches.id, channelAccounts.branchId),
      ),
    )
    .where(
      scopedWhere(
        CHANNEL_ACCOUNT_RESOURCE,
        access,
        eq(channelAccounts.lifecycle, 'active'),
        cursor ? gt(channelAccounts.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(channelAccounts.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map((row) => ({
    channelAccountId: row.id,
    branchId: row.branchId,
    branchName: row.branchName,
    status: channelAvailabilityOf(row, asOf),
  }));
  return channelStatusListSchema.parse({
    items,
    nextCursor: rows.length > limit ? items.at(-1)!.channelAccountId : null,
    asOf: asOf.toISOString(),
  });
}

/** Brainstorm decision 6: only for /channel-accounts/status. The shared evaluator drops
 * archived branches and invalid grants; the loaded inputs are never mutated. */
export async function chatViewBranchScope(tx: Tx, userId: string): Promise<Scope | undefined> {
  const inputs = await loadPermissionInputs(tx, userId);
  if (inputs === undefined) return undefined;
  const copy = {
    ...inputs,
    assignments: inputs.assignments.map((assignment) => ({
      ...assignment,
      role: {
        ...assignment.role,
        grants: assignment.role.grants.map((grant) =>
          grant.permission === 'chat.view' && grant.scope === 'assigned'
            ? { ...grant, scope: 'branch' }
            : grant,
        ),
      },
    })),
  };
  const scope = scopeOf(effectivePermissionsOf(copy), 'chat.view');
  return scope === undefined ? undefined : verifiedScope(scope);
}

/** The access of /channel-accounts/status (brainstorm decision 6), shared with the realtime
 * fan-out (S2-15c): `assigned`/`own` chat.view widens to the user's chat.view branches; no
 * chat.view (or no such branch) is undefined: nothing visible. */
export async function channelStatusAccess(
  tx: Tx,
  access: ScopeAccess,
): Promise<ScopeAccess | undefined> {
  if (access.scope === undefined) return undefined;
  if (access.scope.all || (!access.scope.assigned && !access.scope.own)) return access;
  const extra = await chatViewBranchScope(tx, access.userId);
  if (extra === undefined) return undefined;
  return Object.freeze({ userId: access.userId, scope: extra, branchFilter: access.branchFilter });
}

const accountIdSchema = z.uuid();
export type ChannelAccountState = {
  sessionState: SessionState;
  statusReason: string | null;
  statusChangedAt: Date;
  lastProbeAt: Date | null;
};
/** The current state of the active account `channelAccountId` in the transaction's tenant (RLS),
 * for a realtime event (S2-15c), read once per event and given only to users that
 * channelAccountVisible lets see it. Explicit projection (column grants): never the session or
 * the Zalo identity. A non-UUID id: undefined, no query. */
export async function channelAccountState(
  tx: Tx,
  channelAccountId: string,
): Promise<ChannelAccountState | undefined> {
  if (!accountIdSchema.safeParse(channelAccountId).success) return undefined;
  const [row] = await tx
    .select({
      sessionState: channelAccounts.sessionState,
      statusReason: channelAccounts.statusReason,
      statusChangedAt: channelAccounts.statusChangedAt,
      lastProbeAt: channelAccounts.lastProbeAt,
    })
    .from(channelAccounts)
    .where(and(eq(channelAccounts.id, channelAccountId), eq(channelAccounts.lifecycle, 'active')))
    .limit(1);
  return row;
}

/** Whether `access` reaches the active account `channelAccountId`: the lists' own scope
 * (scopedWhere on CHANNEL_ACCOUNT_RESOURCE, lifecycle active). A non-UUID id: false, no query. */
export async function channelAccountVisible(
  tx: Tx,
  access: ScopeAccess,
  channelAccountId: string,
): Promise<boolean> {
  if (!accountIdSchema.safeParse(channelAccountId).success) return false;
  const rows = await tx
    .select({ id: channelAccounts.id })
    .from(channelAccounts)
    .where(
      scopedWhere(
        CHANNEL_ACCOUNT_RESOURCE,
        access,
        eq(channelAccounts.id, channelAccountId),
        eq(channelAccounts.lifecycle, 'active'),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
