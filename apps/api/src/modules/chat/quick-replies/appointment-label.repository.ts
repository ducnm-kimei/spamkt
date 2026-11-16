import type { Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { appointmentScopeWhere } from '../../booking/appointment-scope.js';

/** Called only after the service has authorized chat.send for this conversation. */
export async function conversationCustomerId(
  tx: Tx,
  conversationId: string,
): Promise<string | null> {
  const { rows } = await tx.execute<{ customerId: string | null }>(sql`
    SELECT customer_id AS "customerId" FROM conversations
    WHERE id = ${conversationId}::uuid AND thread_type = 'user' LIMIT 1`);
  return rows[0]?.customerId ?? null;
}

/** Read only, in the caller's tenant transaction; merged profiles share their kept customer. */
export async function nearestConfirmedStart(
  tx: Tx,
  input: { customerId: string; appointmentScope: { userId: string; scope: Scope } },
): Promise<Date | null> {
  const { rows } = await tx.execute<{ startsAt: string }>(sql`
    SELECT to_char(a.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startsAt"
    FROM appointments a
    JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
    WHERE COALESCE(c.merged_into_id, c.id) = (
      SELECT COALESCE(target.merged_into_id, target.id) FROM customers target
      WHERE target.id = ${input.customerId}::uuid
    ) AND a.status = 'confirmed' AND a.starts_at > clock_timestamp()
      AND ${appointmentScopeWhere(input.appointmentScope)}
    ORDER BY a.starts_at, a.id LIMIT 1`);
  // Raw execute returns timestamps as strings; the generic above does not decode them.
  return rows[0] === undefined ? null : new Date(rows[0].startsAt);
}
