// Recipients of a realtime event (S2-15b; invariants 1, 2; brainstorm D6): among this instance's
// sockets of the tenant, the users the API itself would let see the object NOW. Effective
// permissions come from PermissionsService; the tenant's RBAC version is read once per event from
// PostgreSQL and passed to each user's check (a role change applies to the very next event; a
// matching cache entry needs no transaction), outside any transaction; then one withTenant: the
// live sessions (a candidate session no longer live is dead: never a recipient, cut by the caller)
// and, one user after the other (a Tx is not concurrent), the API's own scope query. No scope logic
// here and no filtering in JS.
import { type AppLogger, LOG } from '@spamkt/logger';
import type { EffectivePermissions } from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { WARN_INTERVAL_MS } from '../../platform/tenant/host.js';
import { LIVE_SESSION_IDS_MAX, liveSessionIds } from '../auth/sessions.repository.js';
import {
  conversationAccessOf,
  findConversationInScope,
  queueCovers,
  queueReachOf,
} from '../chat/conversation-scope.js';
import type { PermissionsService } from '../rbac/permissions.service.js';

export const REALTIME_MAX_CANDIDATES = 500;
export const REALTIME_PERMISSION_CONCURRENCY = 8;

export interface RecipientDeps {
  readonly permissions: Pick<PermissionsService, 'effectivePermissions'> &
    Partial<Pick<PermissionsService, 'rbacVersion'>>;
  readonly logger: AppLogger;
}
/** Whether `userId` (with `effective`) may see the event's object, in the caller's withTenant. */
export type Visible = (tx: Tx, userId: string, effective: EffectivePermissions) => Promise<boolean>;
/** The audiences of an event, built in the recipients' transaction (one read per event). */
export type Plan<A extends { readonly visible: Visible }> = (tx: Tx) => Promise<readonly A[]>;
export interface Recipients<A> {
  /** The planned audiences, and per audience (same order): userId → its live session ids here. */
  readonly audiences: readonly A[];
  readonly recipients: Map<string, Set<string>>[];
  /** Candidate session ids the database no longer accepts. */
  readonly dead: string[];
}

const capped = { at: -Infinity, count: 0 };
function warnCapped(logger: AppLogger, tenantId: string): void {
  capped.count++;
  if (performance.now() - capped.at < WARN_INTERVAL_MS) return;
  const fields = { code: 'REALTIME_CANDIDATES_CAPPED', tenantId, count: capped.count };
  logger.warn(LOG.realtimeDegraded, fields);
  Object.assign(capped, { at: performance.now(), count: 0 });
}

export async function liveRecipients<A extends { readonly visible: Visible }>(
  deps: RecipientDeps,
  tenantId: string,
  candidates: ReadonlyMap<string, ReadonlySet<string>>,
  plan: Plan<A>,
): Promise<Recipients<A>> {
  if (candidates.size === 0) return { audiences: [], recipients: [], dead: [] };
  const sorted = [...candidates.keys()].sort();
  if (sorted.length > REALTIME_MAX_CANDIDATES) warnCapped(deps.logger, tenantId);
  const users = sorted.slice(0, REALTIME_MAX_CANDIDATES);
  const version = await deps.permissions.rbacVersion?.(tenantId);
  const effective = new Map<string, EffectivePermissions>();
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < users.length) {
      const userId = users[next++]!;
      const found = await deps.permissions.effectivePermissions(tenantId, userId, version);
      if (found !== undefined) effective.set(userId, found); // undefined: no such user, skipped
    }
  };
  const lanes = Math.min(REALTIME_PERMISSION_CONCURRENCY, users.length);
  await Promise.all(Array.from({ length: lanes }, lane));
  const pairs = users.flatMap((sub) => [...candidates.get(sub)!].map((sid) => ({ sub, sid })));
  return withTenant(tenantId, async (tx) => {
    const live = new Set<string>();
    for (let i = 0; i < pairs.length; i += LIVE_SESSION_IDS_MAX) {
      for (const sid of await liveSessionIds(tx, pairs.slice(i, i + LIVE_SESSION_IDS_MAX))) {
        live.add(sid);
      }
    }
    const audiences = await plan(tx);
    const recipients = audiences.map(() => new Map<string, Set<string>>());
    for (const userId of users) {
      const sids = new Set([...candidates.get(userId)!].filter((sid) => live.has(sid)));
      const found = effective.get(userId);
      if (found === undefined || sids.size === 0) continue;
      for (const [i, { visible }] of audiences.entries()) {
        if (await visible(tx, userId, found)) recipients[i]!.set(userId, sids);
      }
    }
    return { audiences, recipients, dead: pairs.flatMap((p) => (live.has(p.sid) ? [] : [p.sid])) };
  });
}

const refused = (error: unknown, status: number) =>
  error instanceof AppException && error.getStatus() === status;

/** The API's visibility of a conversation (GET /api/conversations/:id): the 403 of
 * conversationAccessOf and the scoped 404 of findConversationInScope mean "not visible". */
export const conversationVisible =
  (conversationId: string): Visible =>
  async (tx, userId, effective) => {
    let access: ReturnType<typeof conversationAccessOf>;
    try {
      access = conversationAccessOf(effective, userId);
    } catch (error) {
      if (refused(error, 403)) return false;
      throw error;
    }
    try {
      await findConversationInScope(tx, access, conversationId);
      return true;
    } catch (error) {
      if (refused(error, 404)) return false;
      throw error;
    }
  };

/** What an assignee change did to the customer's threads (customer.assignees_changed). */
export interface AssigneeLoss {
  readonly removedUserIds: readonly string[];
  readonly queueBefore: boolean;
  readonly queueAfter: boolean;
}

/** S3-06c (brainstorm §3 item 11): who saw the conversation before an assignee change and no
 * longer does: not visible now, and a removed assignee or, when the thread left the queue, a user
 * whose queue reach (queueReachOf) covers one of its account's branches (`branchIds`, S15-04a).
 * Nobody else learns of the id. */
export const lostConversation =
  (conversationId: string, branchIds: readonly string[], change: AssigneeLoss): Visible =>
  async (tx, userId, effective) => {
    const removed = change.removedUserIds.includes(userId);
    const leftQueue = change.queueBefore && !change.queueAfter;
    if (!removed && !(leftQueue && queueCovers(queueReachOf(effective), branchIds))) return false;
    return !(await conversationVisible(conversationId)(tx, userId, effective));
  };
