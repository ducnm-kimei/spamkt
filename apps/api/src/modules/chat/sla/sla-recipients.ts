// S3-16c; US-INB-14; permissions.md §7.1 item 3; brainstorm §3.5; CLAUDE.md invariants 1, 2:
// who is alerted when a conversation's wait passes the SLA, in the caller's transaction
// (job.inTenant, spa_app under RLS). Candidates: active assignees of the customer (any kind) and
// active staff with a role at the conversation's branch or chain-wide, read in keyset pages
// (assignees first, then by id). Each is checked with their OWN current permissions through the
// API's scope functions (never the permission cache, never by hand), then kept when an assignee or
// when chat.assign covers the branch (a stranger thread alerts managers only). The cap applies to
// the recipients kept (SLA_RECIPIENTS_MAX), not to the candidates (review #696); at most
// SLA_CANDIDATES_MAX candidates are examined, so one job's work stays bounded. Ids only.
import { scopeOf } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { conversationAccessOf, findConversationInScope } from '../conversation-scope.js';

export const SLA_RECIPIENTS_MAX = 200;
/** Hard bound on the candidates one alert examines (each costs a permission read). */
export const SLA_CANDIDATES_MAX = 2000;
const PAGE = 100;

export interface SlaConversation {
  readonly id: string;
  readonly branchId: string;
  readonly customerId: string | null;
}

const denied = (error: unknown) =>
  error instanceof AppException && [403, 404].includes(error.getStatus());

/** Lower-case ids of the users to alert, assignees first, no duplicate. */
export async function slaRecipients(tx: Tx, conv: SlaConversation): Promise<string[]> {
  const assigned = sql`EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = u.tenant_id AND a.user_id = u.id
      AND a.customer_id = ${conv.customerId}::uuid)`;
  const branchId = conv.branchId.toLowerCase();
  const found = new Set<string>();
  let after: { rank: number; id: string } | undefined;
  let examined = 0;
  while (found.size < SLA_RECIPIENTS_MAX && examined < SLA_CANDIDATES_MAX) {
    const next =
      after === undefined
        ? sql`true`
        : sql`(c.rank, c.id) > (${after.rank}::int, ${after.id}::uuid)`;
    const limit = Math.min(PAGE, SLA_CANDIDATES_MAX - examined);
    const { rows } = await tx.execute<{ id: string; rank: number }>(sql`SELECT c.id::text AS id,
        c.rank FROM (SELECT u.id, CASE WHEN ${assigned} THEN 0 ELSE 1 END AS rank
          FROM users u
          WHERE u.status = 'active' AND (${assigned} OR EXISTS (SELECT 1 FROM user_branch_roles r
            WHERE r.tenant_id = u.tenant_id AND r.user_id = u.id
              AND (r.branch_id = ${conv.branchId}::uuid OR r.branch_id IS NULL)))) c
      WHERE ${next} ORDER BY c.rank, c.id LIMIT ${limit}`);
    for (const row of rows) {
      examined += 1;
      after = { rank: row.rank, id: row.id };
      if (found.size === SLA_RECIPIENTS_MAX) break;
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
      if (row.rank === 0 || covers) found.add(userId);
    }
    if (rows.length < limit) break;
  }
  return [...found];
}
