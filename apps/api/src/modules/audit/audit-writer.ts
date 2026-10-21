// AuditWriter (CLAUDE.md invariant 8, S0-07b): the ONLY writer of audit_logs. record(tx, entry)
// runs inside the caller's withTenant transaction, after the business write; it never opens one,
// keeps the Tx or publishes. One statement (a data-modifying CTE) inserts the event into
// outbox_events and, from the row it RETURNs, the audit row with the same id and created_at (server
// now()): business change, event and audit row commit or roll back together, one audit row per
// event (#90 item 1). S0-08 relays the event, never writes audit_logs. tenant_id comes from the
// transaction (app.tenant_id), never the caller; the request context goes to the audit row only.
// Errors are AuditError with a fixed message; withTenant's DbAccessError passes through; nothing is
// logged. An invalid entry first aborts the caller's transaction (P0001), then throws: a caller
// swallowing the AuditError still cannot commit (withTenant rolls back, TX_ABORTED).
// recordStandalone(tenantId, entry), failure-path events only (auth.login_failed), commits in its
// own withTenant after the failed operation's has settled (inside one: TX_NESTED).
import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { DbAccessError, sqlStateOf, type Tx, withTenant } from '../../platform/db/index.js';
import { AuditError, type AuditEntry, type AuditEntryOf } from './audit-entry.js';
import { sanitizeAuditEntry, type SanitizedAuditEntry } from './audit-entry.js';

/** Failure-path events that must outlive the failed operation's rollback (recordStandalone). */
type Standalone = 'auth.login_failed';
const STANDALONE = new Set<string>(['auth.login_failed' satisfies Standalone]);

/** Version of the outbox payload shape below; bump it with any change to that shape. */
export const AUDIT_PAYLOAD_VERSION = 1;
/** Outbox event type of an audit action: `audit.<action>`. */
export const auditEventType = (action: string) => `audit.${action}`;

export interface RecordedAuditEvent {
  /** Id of both the outbox event and its audit row. */
  id: string;
  /** created_at (in audit_logs' key and partition key), exact: `2026-10-21T03:04:05.123456Z`. */
  createdAt: string;
}

@Injectable()
export class AuditWriter {
  /** Writes the event and its audit row in the caller's transaction (one statement). */
  async record(
    tx: Tx,
    entry: Exclude<AuditEntry, { action: Standalone }>,
  ): Promise<RecordedAuditEvent> {
    let e: SanitizedAuditEntry;
    try {
      e = sanitizeAuditEntry(entry);
      if (STANDALONE.has(e.action)) throw new AuditError('AUDIT_ENTRY_INVALID');
    } catch (error) {
      await abortTransaction(tx);
      throw error;
    }
    return insert(tx, e);
  }

  /** Failure-path events only: commits in its own transaction, outside any business one. */
  async recordStandalone(
    tenantId: string,
    entry: AuditEntryOf<Standalone>,
  ): Promise<RecordedAuditEvent> {
    const e = sanitizeAuditEntry(entry);
    if (!STANDALONE.has(e.action)) throw new AuditError('AUDIT_ENTRY_INVALID');
    return withTenant(tenantId, (tx) => insert(tx, e));
  }
}

/** Puts the caller's transaction in the aborted state; it can then only roll back. */
async function abortTransaction(tx: Tx): Promise<void> {
  try {
    await tx.execute(
      sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'audit entry invalid' USING ERRCODE = 'P0001'; END $$`),
    );
  } catch {
    // Expected (P0001), or the tx was already aborted or settled: the AuditError follows either way.
  }
}

async function insert(tx: Tx, e: SanitizedAuditEntry): Promise<RecordedAuditEvent> {
  // Only validated ids, codes and the marker: JSON.stringify cannot meet a Sensitive here.
  const payload = JSON.stringify({
    action: e.action,
    actor: e.actor,
    object: { type: e.objectType, id: e.objectId },
    before: e.before,
    after: e.after,
  });
  let rows: { id?: unknown; created_at?: unknown }[];
  try {
    ({ rows } = await tx.execute<{ id: string; created_at: string }>(sql`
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
      RETURNING id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                AS created_at`));
  } catch (error) {
    throw toAuditError(error);
  }
  const [row] = rows;
  if (rows.length !== 1 || typeof row?.id !== 'string' || typeof row.created_at !== 'string') {
    throw new AuditError('AUDIT_DB_FAILED');
  }
  return { id: row.id, createdAt: row.created_at };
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
