// AuditWriter (CLAUDE.md invariant 8, S0-07b): the ONLY writer of audit_logs. record(tx, entry)
// runs inside the caller's withTenant transaction, never opens one, never keeps the Tx and never
// publishes anything itself:
//
//   await withTenant(tenantId, async (tx) => {
//     await roles.update(tx, ...);
//     await audit.record(tx, { action: 'role.updated', actor: { kind: 'user', id }, ... });
//   });
//
// One SQL statement (a data-modifying CTE) inserts the sanitized event into outbox_events and,
// from the row it RETURNs, the audit row with the same id (audit_logs_id_is_outbox_event) and the
// same transaction timestamp (both created_at are server-set now()). The business change, the
// outbox event and the audit row therefore commit or roll back together, and an event can never
// get a second audit row from another statement (#90 item 1). S0-08 relays the committed event; it
// never writes audit_logs. tenant_id comes from the transaction (app.tenant_id, no missing_ok: no
// context means an error), never from the caller. The request context (IP, device, request id)
// goes to the audit row only, so the outbox payload, which S0-08 publishes, holds ids and codes
// alone. Failures surface as AuditError with a fixed message; withTenant's DbAccessError (TX_SETTLED,
// TX_NESTED, ...) passes through unchanged. Nothing is logged here.
import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { DbAccessError, sqlStateOf, type Tx } from '../../platform/db/index.js';
import { AuditError, type AuditEntry, sanitizeAuditEntry } from './audit-entry.js';

/** Version of the outbox payload shape below; bump it with any change to that shape. */
export const AUDIT_PAYLOAD_VERSION = 1;
/** Outbox event type of an audit action: `audit.<action>`. */
export const auditEventType = (action: string) => `audit.${action}`;

export interface RecordedAuditEvent {
  /** Id of both the outbox event and its audit row. */
  id: string;
  createdAt: Date;
}

@Injectable()
export class AuditWriter {
  /** Writes the event and its audit row in the caller's transaction (one statement). */
  async record(tx: Tx, entry: AuditEntry): Promise<RecordedAuditEvent> {
    const e = sanitizeAuditEntry(entry);
    // Only validated ids, codes and the marker: JSON.stringify cannot meet a Sensitive here.
    const payload = JSON.stringify({
      action: e.action,
      actor: e.actor,
      object: { type: e.objectType, id: e.objectId },
      before: e.before,
      after: e.after,
    });
    let rows: { id?: unknown; created_ms?: unknown }[];
    try {
      ({ rows } = await tx.execute<{ id: string; created_ms: number }>(sql`
        WITH event AS (
          INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
          VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid,
                  ${auditEventType(e.action)}, ${AUDIT_PAYLOAD_VERSION}, ${payload}::jsonb)
          RETURNING id, tenant_id, payload
        )
        INSERT INTO audit_logs (id, tenant_id, outbox_event_id, actor_kind, actor_id, action,
                                object_type, object_id, before, after, ip, device, request_id)
        SELECT id, tenant_id, id, payload #>> '{actor,kind}', (payload #>> '{actor,id}')::uuid,
               payload ->> 'action', payload #>> '{object,type}', (payload #>> '{object,id}')::uuid,
               NULLIF(payload -> 'before', 'null'), NULLIF(payload -> 'after', 'null'),
               ${e.context.ip}::inet, ${e.context.device}, ${e.context.requestId}::uuid
          FROM event
        RETURNING id, (extract(epoch FROM created_at) * 1000)::float8 AS created_ms`));
    } catch (error) {
      throw toAuditError(error);
    }
    const [row] = rows;
    if (rows.length !== 1 || typeof row?.id !== 'string' || typeof row.created_ms !== 'number') {
      throw new AuditError('AUDIT_DB_FAILED');
    }
    return { id: row.id, createdAt: new Date(row.created_ms) };
  }
}

/**
 * Keeps withTenant's own errors, else a fixed AuditError with the SQLSTATE only: the driver error
 * (its message holds the SQL and parameters) is dropped, not even kept as `cause`.
 */
function toAuditError(error: unknown): Error {
  if (error instanceof DbAccessError) return error;
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  if (cause instanceof DbAccessError) return cause;
  return new AuditError('AUDIT_DB_FAILED', sqlStateOf(error));
}
