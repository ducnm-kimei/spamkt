// channel-account.repository: S2-03; erd.md §2.1, §8, decision 13; CLAUDE.md invariants 1, 5, 7.
// AccountOwnership for the relay #102, wired in S2-14. Every function runs inside the caller's
// withTenant transaction; RLS decides the tenant. Audit and outbox are written by S2-11.
import type { ChannelKind } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { channelAccounts } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import type { AccountOwnership } from '../../platform/queue/index.js';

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
  return { ok: true, id };
}
