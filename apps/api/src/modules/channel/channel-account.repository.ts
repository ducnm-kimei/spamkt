// channel-account.repository: S2-03; erd.md §2.1, §8, decision 13; CLAUDE.md invariants 1, 5, 7.
// AccountOwnership: accountBelongsToTenant (active only) for verifyAccount at enqueue time;
// accountOfTenant (any lifecycle) for the relay #102, outbox replay and the send processor (S2-14).
// Every function runs inside the caller's withTenant transaction; RLS decides the tenant.
// Audit and outbox are written by ChannelAccountService, S2-11b. S15-03b: list and
// findConnectableAccount are scoped by the account's branch list (connectScope).
import {
  channelAccountSchema,
  type ChannelAccount,
  type ChannelAccountList,
  type ChannelKind,
} from '@spamkt/shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { channelAccounts } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import type { AccountOwnership } from '../../platform/queue/index.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';
import { connectScope } from './channel-account-branches.repository.js';
import { syncPlatformChannelHealth } from './platform-health-sync.js';

// Every SELECT-granted column except sessionEnc. Never select without this projection;
// never use Drizzle insert or an empty returning clause on this table (column grants).
export const CHANNEL_ACCOUNT_COLUMNS = {
  id: channelAccounts.id,
  tenantId: channelAccounts.tenantId,
  branchId: channelAccounts.branchId,
  kind: channelAccounts.kind,
  lifecycle: channelAccounts.lifecycle,
  desiredState: channelAccounts.desiredState,
  sessionState: channelAccounts.sessionState,
  statusReason: channelAccounts.statusReason,
  closeCode: channelAccounts.closeCode,
  statusChangedAt: channelAccounts.statusChangedAt,
  lastEventAt: channelAccounts.lastEventAt,
  lastProbeAt: channelAccounts.lastProbeAt,
  lastConnectedAt: channelAccounts.lastConnectedAt,
  lastStatusAt: channelAccounts.lastStatusAt,
  displayName: channelAccounts.displayName,
  selfUid: channelAccounts.selfUid,
  sessionKeyVersion: channelAccounts.sessionKeyVersion,
  sendLimits: channelAccounts.sendLimits,
  removedAt: channelAccounts.removedAt,
  createdBy: channelAccounts.createdBy,
  createdAt: channelAccounts.createdAt,
  updatedAt: channelAccounts.updatedAt,
};

export const accountBelongsToTenant: AccountOwnership = async (tx, channelAccountId) => {
  if (!z.uuid().safeParse(channelAccountId).success) return false;
  const rows = await tx
    .select({ id: channelAccounts.id })
    .from(channelAccounts)
    .where(and(eq(channelAccounts.id, channelAccountId), eq(channelAccounts.lifecycle, 'active')))
    .limit(1);
  return rows.length > 0;
};

/** Any lifecycle: "foreign" means another tenant's, not removed. Used by the relay, outbox replay
 * and the send processor (S2-14c): a removed account's queued messages must reach the processor and
 * fail `channel_removed` instead of being dead-lettered. */
export const accountOfTenant: AccountOwnership = async (tx, channelAccountId) => {
  if (!z.uuid().safeParse(channelAccountId).success) return false;
  const rows = await tx
    .select({ id: channelAccounts.id })
    .from(channelAccounts)
    .where(eq(channelAccounts.id, channelAccountId))
    .limit(1);
  return rows.length > 0;
};

export type ChannelAccountRefusal =
  'BRANCH_NOT_FOUND' | 'BRANCH_ARCHIVED' | 'CHANNEL_ACCOUNT_LIMIT';
export type CreateChannelAccountResult =
  { ok: true; id: string } | { ok: false; code: ChannelAccountRefusal };

export async function createChannelAccount(
  tx: Tx,
  input: { tenantId: string; branchId: string; kind: ChannelKind; createdBy: string; id?: string },
  accountsPerBranch: number,
): Promise<CreateChannelAccountResult> {
  if (!Number.isInteger(accountsPerBranch) || accountsPerBranch <= 0) {
    throw new RangeError('accountsPerBranch must be a positive integer');
  }
  // The per-branch lock serialises connects of the same branch; FOR NO KEY UPDATE is compatible
  // with foreign keys' FOR KEY SHARE. Never lock tenants; no RBAC lock (erd.md §4).
  const branch = await tx.execute<{ status: string }>(sql`
    SELECT status FROM branches
    WHERE tenant_id = ${input.tenantId} AND id = ${input.branchId} FOR NO KEY UPDATE
  `);
  if (!branch.rows[0]) return { ok: false, code: 'BRANCH_NOT_FOUND' };
  if (branch.rows[0].status === 'archived') return { ok: false, code: 'BRANCH_ARCHIVED' };
  const count = await tx.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM channel_accounts
    WHERE tenant_id = ${input.tenantId} AND branch_id = ${input.branchId} AND lifecycle = 'active'
  `);
  if (count.rows[0]!.count >= accountsPerBranch)
    return { ok: false, code: 'CHANNEL_ACCOUNT_LIMIT' };
  const id = input.id ?? uuidv7();
  await tx.execute(sql`
    INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
    VALUES (${id}, ${input.tenantId}, ${input.branchId}, ${input.kind}, ${input.createdBy})
  `);
  await syncPlatformChannelHealth(tx, id);
  return { ok: true, id };
}

// The projected database shape remains internal; only these contract fields leave the API.
type ChannelAccountRow = Pick<
  typeof channelAccounts.$inferSelect,
  keyof typeof CHANNEL_ACCOUNT_COLUMNS
>;
export function channelAccountView(row: ChannelAccountRow): ChannelAccount {
  return channelAccountSchema.parse({
    id: row.id,
    branchId: row.branchId,
    kind: row.kind,
    desiredState: row.desiredState,
    sessionState: row.sessionState,
    statusReason: row.statusReason,
    statusChangedAt: row.statusChangedAt.toISOString(),
    lastConnectedAt: row.lastConnectedAt?.toISOString() ?? null,
    displayName: row.displayName,
    createdAt: row.createdAt.toISOString(),
  });
}

/** S15-03b: the active accounts in the caller's `channel.connect` scope (connectScope); the
 * `branchId` filter matches every account linked to that branch (its branch list, ADR 0003 M1). */
export async function listChannelAccounts(
  tx: Tx,
  access: ScopeAccess,
  { cursor, limit, branchId }: { cursor?: string; limit: number; branchId?: string },
): Promise<ChannelAccountList> {
  const rows = await tx
    .select(CHANNEL_ACCOUNT_COLUMNS)
    .from(channelAccounts)
    .where(
      and(
        eq(channelAccounts.lifecycle, 'active'),
        cursor ? gt(channelAccounts.id, cursor) : undefined,
        branchId
          ? sql`EXISTS (SELECT 1 FROM channel_account_branches f
              WHERE f.tenant_id = ${channelAccounts.tenantId}
                AND f.channel_account_id = ${channelAccounts.id} AND f.branch_id = ${branchId})`
          : undefined,
        connectScope(access, channelAccounts.id),
      ),
    )
    .orderBy(asc(channelAccounts.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map(channelAccountView);
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

export async function findActiveChannelAccount(
  tx: Tx,
  id: string,
  lock: 'none' | 'no_key_update' = 'none',
): Promise<ChannelAccountRow | undefined> {
  if (!z.uuid().safeParse(id).success) return undefined;
  const query = tx
    .select(CHANNEL_ACCOUNT_COLUMNS)
    .from(channelAccounts)
    .where(and(eq(channelAccounts.id, id), eq(channelAccounts.lifecycle, 'active')))
    .limit(1);
  const [row] = await (lock === 'no_key_update' ? query.for('no key update') : query);
  return row;
}

/** S15-03b: findActiveChannelAccount within the caller's `channel.connect` scope (else undefined,
 * the scoped 404). */
export async function findConnectableAccount(
  tx: Tx,
  access: ScopeAccess,
  id: string,
  lock: 'none' | 'no_key_update' = 'none',
): Promise<ChannelAccountRow | undefined> {
  if (!z.uuid().safeParse(id).success) return undefined;
  const query = tx
    .select(CHANNEL_ACCOUNT_COLUMNS)
    .from(channelAccounts)
    .where(
      and(
        eq(channelAccounts.id, id),
        eq(channelAccounts.lifecycle, 'active'),
        connectScope(access, channelAccounts.id),
      ),
    )
    .limit(1);
  const [row] = await (lock === 'no_key_update' ? query.for('no key update') : query);
  return row;
}

export async function lockBranch(tx: Tx, branchId: string): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT 1 FROM branches
    WHERE tenant_id = current_setting('app.tenant_id')::uuid AND id = ${branchId}
    FOR NO KEY UPDATE
  `);
  return result.rows.length > 0;
}

export async function requestRunning(tx: Tx, id: string): Promise<number> {
  const result = await tx.execute(sql`
    UPDATE channel_accounts SET desired_state = 'running', updated_at = now()
    WHERE id = ${id} AND lifecycle = 'active' AND desired_state = 'stopped'
  `);
  return result.rowCount ?? 0;
}

export async function markChannelAccountRemoved(tx: Tx, id: string): Promise<number> {
  const result = await tx.execute(sql`
    UPDATE channel_accounts
    SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now(), updated_at = now()
    WHERE id = ${id} AND lifecycle = 'active'
  `);
  const removed = result.rowCount ?? 0;
  // The definer deletes the platform row of a removed account.
  if (removed === 1) await syncPlatformChannelHealth(tx, id);
  return removed;
}
