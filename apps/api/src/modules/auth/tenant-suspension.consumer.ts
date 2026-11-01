// Tenant side of a suspension (S1-16m; CLAUDE.md invariant 1, Q-19 (a)): on the outbox event
// `tenant.suspended`, spa_app revokes the tenant's durable sessions inside withTenant (reason
// `tenant_suspended`). Login, refresh and every access token are ALREADY refused by the tenant
// status and the session cutoff (SESSION_LIVE), so this sweep is hygiene (session lists, cleanup)
// that never decides access: a lost pub/sub message changes nothing a request can do. It touches
// sessions only (no refresh token, no user, no Zalo listener: the listener keeps receiving and
// storing messages while the tenant is suspended, invariant 4). Idempotent.
import { TENANT_SUSPENDED, PLATFORM_TENANT_EVENTS } from '@spamkt/shared';
import { and, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { userSessions } from '../../db/schema/index.js';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';

/** Revokes every unrevoked session created at or before `cutoffIso` (microsecond text, compared in
 * SQL so no precision is lost); returns how many. */
export async function revokeSuspendedTenantSessions(
  tenantId: string,
  cutoffIso: string,
): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const revoked = await tx
      .update(userSessions)
      .set({ revokedAt: sql`now()`, revokeReason: 'tenant_suspended', updatedAt: sql`now()` })
      .where(
        and(
          isNull(userSessions.revokedAt),
          sql`${userSessions.createdAt} <= ${cutoffIso}::timestamptz`,
        ),
      )
      .returning({ id: userSessions.id });
    return revoked.length;
  });
}

const schema = PLATFORM_TENANT_EVENTS[TENANT_SUSPENDED][1];

export const tenantSuspendedSubscription: EventSubscription<z.infer<typeof schema>> = {
  type: TENANT_SUSPENDED,
  version: 1,
  schema,
  handle: async ({ tenantId, data }) => {
    // The tenant is the channel's (the relay's row), never the payload's: a mismatch is refused.
    if (data.tenantId !== tenantId) throw new Error('TENANT_MISMATCH');
    await revokeSuspendedTenantSessions(tenantId, data.sessionCutoffAt);
  },
};
