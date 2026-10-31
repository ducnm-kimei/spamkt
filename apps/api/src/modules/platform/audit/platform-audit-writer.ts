// PlatformAuditWriter (S1-15c; US-AUD-03; CLAUDE.md invariant 8): the ONLY writer of
// platform_audit_logs (append-only, migration 0020). record(tx, entry) runs inside the caller's
// TENANT-FREE withPlatform transaction, after the state change it audits, and never opens one or
// keeps the Tx: the change and its audit row commit or roll back together. An invalid entry, or a
// transaction with a tenant context (withPlatformTenant: tenant-targeted actions are written by the SQL function
// platform_record_tenant_audit, migration 0024, and mirrored by a typed wrapper in a later PR, not here), first aborts the caller's transaction (P0001), then throws, so a caller
// swallowing the AuditError cannot commit. recordStandalone(entry), failure-path events only
// (platform.auth.login_failed), commits in its own withPlatform after the failed operation has
// settled (inside one: TX_NESTED), so the audit of a refused login survives the refusal.
// One raw INSERT with an explicit column list: spa_platform cannot write created_at
// (server-stamped), and target_tenant_id stays NULL. No tenant table, audit_logs or outbox_events
// is touched. Errors as the tenant AuditWriter's (toAuditError): a fixed message and the SQLSTATE
// at most; nothing is logged.
import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { abortTransaction, type Tx, withPlatform } from '../../../platform/db/index.js';
import { AuditError } from '../../audit/audit-entry.js';
import { toAuditError } from '../../audit/audit-writer.js';
import {
  type PlatformAuditEntry,
  type PlatformAuditEntryOf,
  sanitizePlatformAuditEntry,
  type SanitizedPlatformAuditEntry,
} from './platform-audit-entry.js';

type Standalone = 'platform.auth.login_failed';
const STANDALONE = new Set<string>(['platform.auth.login_failed' satisfies Standalone]);

export interface RecordedPlatformAuditEvent {
  id: string;
  /** created_at, exact: `2026-10-24T03:04:05.123456Z`. */
  createdAt: string;
}

@Injectable()
export class PlatformAuditWriter {
  /** Writes the audit row in the caller's tenant-free withPlatform transaction. */
  async record(
    tx: Tx,
    entry: Exclude<PlatformAuditEntry, { action: Standalone }>,
  ): Promise<RecordedPlatformAuditEvent> {
    let e: SanitizedPlatformAuditEntry;
    try {
      e = sanitizePlatformAuditEntry(entry);
      if (STANDALONE.has(e.action)) throw new AuditError('AUDIT_ENTRY_INVALID');
    } catch (error) {
      await abortTransaction(tx);
      throw error;
    }
    const recorded = await insert(tx, e);
    if (recorded === undefined) {
      await abortTransaction(tx);
      throw new AuditError('PLATFORM_AUDIT_CONTEXT');
    }
    return recorded;
  }

  /** Failure-path events only: commits in its own transaction, outside any other one. */
  async recordStandalone(
    entry: PlatformAuditEntryOf<Standalone>,
  ): Promise<RecordedPlatformAuditEvent> {
    const e = sanitizePlatformAuditEntry(entry);
    if (!STANDALONE.has(e.action)) throw new AuditError('AUDIT_ENTRY_INVALID');
    const recorded = await withPlatform((tx) => insert(tx, e));
    if (recorded === undefined) throw new AuditError('PLATFORM_AUDIT_CONTEXT'); // unreachable
    return recorded;
  }
}

/** The row, or undefined (nothing written) when the transaction carries a tenant context. */
async function insert(
  tx: Tx,
  e: SanitizedPlatformAuditEntry,
): Promise<RecordedPlatformAuditEvent | undefined> {
  // Only validated ids, counts and codes reach the JSON.
  const after = e.after === null ? null : JSON.stringify(e.after);
  let rows: { id?: unknown; created_at?: unknown }[];
  try {
    ({ rows } = await tx.execute<{ id: string; created_at: string }>(sql`
      INSERT INTO platform_audit_logs (id, admin_id, action, target_tenant_id, before, after, ip,
                                       request_id)
      SELECT ${uuidv7()}::uuid, ${e.adminId}::uuid, ${e.action}, NULL, NULL, ${after}::jsonb,
             ${e.ip}::inet, ${e.requestId}::uuid
       WHERE coalesce(current_setting('app.tenant_id', true), '') = ''
      RETURNING id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                AS created_at`));
  } catch (error) {
    throw toAuditError(error);
  }
  if (rows.length === 0) return undefined;
  const [row] = rows;
  if (rows.length !== 1 || typeof row?.id !== 'string' || typeof row.created_at !== 'string') {
    throw new AuditError('AUDIT_DB_FAILED');
  }
  return { id: row.id, createdAt: row.created_at };
}
