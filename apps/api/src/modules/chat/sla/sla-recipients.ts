// S3-16c; US-INB-14; permissions.md §7.1 item 3; brainstorm §3.5; CLAUDE.md invariants 1, 2:
// who is alerted when a conversation's wait passes the SLA, in the caller's transaction
// (job.inTenant, spa_app under RLS). Candidates: active assignees of the customer (any kind) and
// active staff with a role at the conversation's branch or chain-wide, at most SLA_RECIPIENTS_MAX.
// Each is checked with their OWN current permissions through the API's scope functions (never the
// permission cache, never by hand), then kept when an assignee or when chat.assign covers the
// branch (a stranger thread alerts managers only). Ids only.
import { scopeOf } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { conversationAccessOf, findConversationInScope } from '../conversation-scope.js';

export const SLA_RECIPIENTS_MAX = 200;

export interface SlaConversation {
  readonly id: string;
  readonly branchId: string;
  readonly customerId: string | null;
}

const denied = (error: unknown) =>
  error instanceof AppException && [403, 404].includes(error.getStatus());

/** Lower-case ids of the users to alert, assignees first, no duplicate. */
export async function slaRecipients(tx: Tx, conv: SlaConversation): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string; assignee: boolean }>(sql`SELECT u.id::text AS id,
      EXISTS (SELECT 1 FROM customer_assignees a
        WHERE a.tenant_id = u.tenant_id AND a.user_id = u.id
          AND a.customer_id = ${conv.customerId}::uuid) AS assignee
    FROM users u
    WHERE u.status = 'active' AND (
      EXISTS (SELECT 1 FROM customer_assignees a
        WHERE a.tenant_id = u.tenant_id AND a.user_id = u.id
          AND a.customer_id = ${conv.customerId}::uuid)
      OR EXISTS (SELECT 1 FROM user_branch_roles r
        WHERE r.tenant_id = u.tenant_id AND r.user_id = u.id
          AND (r.branch_id = ${conv.branchId}::uuid OR r.branch_id IS NULL)))
    ORDER BY assignee DESC, u.id LIMIT ${SLA_RECIPIENTS_MAX}`);
  const branchId = conv.branchId.toLowerCase();
  const found = new Set<string>();
  for (const row of rows) {
    const userId = row.id.toLowerCase();
    if (found.has(userId)) continue;
    const loaded = await loadEffectivePermissions(tx, userId);
    if (loaded === undefined) continue;
    try {
      const access = conversationAccessOf(loaded.effective, userId);
      await findConversationInScope(tx, access, conv.id);
    } catch (error) {
      if (denied(error)) continue;
      throw error;
    }
    const assign = scopeOf(loaded.effective, 'chat.assign');
    const covers =
      assign !== undefined &&
      (assign.all || assign.branchIds.some((id) => id.toLowerCase() === branchId));
    if (row.assignee || covers) found.add(userId);
  }
  return [...found];
}
