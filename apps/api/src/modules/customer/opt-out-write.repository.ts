// S6-06a; erd.md section 16, decisions 42 and 44, Q-51 (a): the one writer of opt_outs and
// opt_out_events, used by the keyword job and the staff API. Runs in the caller's transaction
// (withTenant, spa_app RLS): opens none and keeps no `tx`. Takes the kept profile's customers lock
// first (decision 42), acts on the whole merge lineage (decision 44). Audit and outbox carry ids and
// codes only, never message text. A keyword replay is detected by a read before the INSERT: a
// 23505 would abort the transaction.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import type { AuditContext } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';

export type OptOutChange =
  | { action: 'opted_out'; source: 'customer_keyword'; message: { id: string; sentAt: string } }
  | { action: 'opted_out'; source: 'staff'; reasonCode: 'customer_request'; actorUserId: string }
  | {
      action: 'opted_in';
      source: 'staff';
      reasonCode: 'customer_request' | 'entered_by_mistake';
      actorUserId: string;
    };

const TENANT = sql`current_setting('app.tenant_id')::uuid`;

const uuid = z.uuid();
const MAX_ROOT_HOPS = 5;

// Lock-then-validate (decision 42): a merge may commit while we wait on the lock, so after taking
// it re-read merged_into_id and follow it until the locked row is not merged away. Each transaction
// holds one customer lock: a lock on a merged-away row is released by rolling back to a savepoint
// before the next candidate is locked (holding it while waiting on the root deadlocks with
// applyMerge, which locks the root and then updates the rows merged into it).
async function lockLineageRoot(tx: Tx, customerId: string): Promise<string> {
  let candidate = customerId;
  for (let hop = 0; hop < MAX_ROOT_HOPS; hop++) {
    const found = await tx.execute<{ kept: string }>(
      sql`SELECT coalesce(merged_into_id, id) AS kept FROM customers
          WHERE tenant_id = ${TENANT} AND id = ${candidate}::uuid`,
    );
    const kept = found.rows[0]?.kept;
    if (kept === undefined) throw new Error('CUSTOMER_NOT_FOUND');
    await tx.execute(sql`SAVEPOINT opt_out_lock`);
    const locked = await tx.execute<{ mergedIntoId: string | null }>(
      sql`SELECT merged_into_id AS "mergedIntoId" FROM customers
          WHERE tenant_id = ${TENANT} AND id = ${kept}::uuid FOR NO KEY UPDATE`,
    );
    // undefined: row gone; null: kept root; otherwise the row it was merged into.
    const next = locked.rows[0]?.mergedIntoId;
    if (next === null) {
      await tx.execute(sql`RELEASE SAVEPOINT opt_out_lock`);
      return kept;
    }
    await tx.execute(sql`ROLLBACK TO SAVEPOINT opt_out_lock`);
    await tx.execute(sql`RELEASE SAVEPOINT opt_out_lock`);
    if (next === undefined) throw new Error('CUSTOMER_NOT_FOUND');
    candidate = next;
  }
  throw new Error('CUSTOMER_LINEAGE_UNSTABLE');
}

export async function applyOptOutChange(
  tx: Tx,
  audit: AuditWriter,
  customerId: string,
  change: OptOutChange,
  ctx?: AuditContext,
): Promise<{ changed: boolean; keptCustomerId: string }> {
  if (!uuid.safeParse(customerId).success) throw new Error('CUSTOMER_NOT_FOUND');
  const kept = await lockLineageRoot(tx, customerId);
  const { rows: chain } = await tx.execute<{ customerId: string; status: string }>(
    sql`SELECT o.customer_id AS "customerId", o.status FROM opt_outs o
        WHERE o.tenant_id = ${TENANT}
          AND o.customer_id IN (SELECT c.id FROM customers c
                                WHERE c.tenant_id = ${TENANT}
                                  AND coalesce(c.merged_into_id, c.id) = ${kept}::uuid)`,
  );
  const optedOutRows = chain.filter((r) => r.status === 'opted_out');
  const unchanged = { changed: false, keptCustomerId: kept };
  const actorUserId = change.source === 'staff' ? change.actorUserId : null;
  const reasonCode = change.source === 'staff' ? change.reasonCode : 'keyword';
  const message = change.source === 'customer_keyword' ? change.message : null;

  const insertEvent = (rowCustomerId: string) =>
    tx.execute(
      sql`INSERT INTO opt_out_events (id, tenant_id, customer_id, action, source, reason_code,
                                      actor_user_id, source_message_id, source_message_sent_at)
          VALUES (${uuidv7()}::uuid, ${TENANT}, ${rowCustomerId}::uuid, ${change.action},
                  ${change.source}, ${reasonCode}, ${actorUserId}::uuid,
                  ${message?.id ?? null}::uuid, ${message?.sentAt ?? null}::timestamptz)`,
    );

  if (change.action === 'opted_out') {
    if (optedOutRows.length > 0) return unchanged;
    if (message !== null) {
      const seen = await tx.execute(
        sql`SELECT 1 FROM opt_out_events
            WHERE tenant_id = ${TENANT} AND source_message_id = ${message.id}::uuid`,
      );
      if (seen.rows.length > 0) return unchanged;
    }
    await tx.execute(
      sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, source_message_id,
                                source_message_sent_at, changed_by, changed_at)
          VALUES (${TENANT}, ${kept}::uuid, 'opted_out', ${change.source},
                  ${message?.id ?? null}::uuid, ${message?.sentAt ?? null}::timestamptz,
                  ${actorUserId}::uuid, now())
          ON CONFLICT (tenant_id, customer_id) DO UPDATE
          SET status = excluded.status, source = excluded.source,
              source_message_id = excluded.source_message_id,
              source_message_sent_at = excluded.source_message_sent_at,
              changed_by = excluded.changed_by, changed_at = excluded.changed_at,
              updated_at = now()`,
    );
    await insertEvent(kept);
    await tx.execute(
      sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
          VALUES (${uuidv7()}::uuid, ${TENANT}, 'customer.opted_out', 1,
                  ${JSON.stringify({ customerId: kept })}::jsonb)`,
    );
  } else {
    if (optedOutRows.length === 0) return unchanged;
    for (const row of optedOutRows) {
      await tx.execute(
        sql`UPDATE opt_outs SET status = 'opted_in', source = 'staff',
                source_message_id = NULL, source_message_sent_at = NULL,
                changed_by = ${actorUserId}::uuid, changed_at = now(), updated_at = now()
            WHERE tenant_id = ${TENANT} AND customer_id = ${row.customerId}::uuid`,
      );
      await insertEvent(row.customerId);
    }
  }
  await audit.record(tx, {
    action: 'customer.opt_out_changed',
    actor: actorUserId === null ? { kind: 'system' } : { kind: 'user', id: actorUserId },
    objectId: kept,
    after: { action: change.action, source: change.source, reasonCode },
    ...(ctx === undefined ? {} : { context: ctx }),
  });
  return { changed: true, keptCustomerId: kept };
}
