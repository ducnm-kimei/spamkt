// PlatformAuditWriter (S1-15c; US-AUD-03; CLAUDE.md invariant 8): the ONLY writer of
// platform_audit_logs (append-only, migration 0020). record(tx, entry) runs inside the caller's
// withPlatform transaction, after the state change it audits, and never opens one or keeps the
// Tx: the change and its audit row commit or roll back together. An invalid entry first aborts the
// caller's transaction (P0001), then throws, so a caller swallowing the AuditError cannot commit.
// recordStandalone(entry), failure-path events only (platform.auth.login_failed), commits in its
// own withPlatform after the failed operation has settled (inside one: TX_NESTED), so the audit of
// a refused login survives the refusal. One raw INSERT with an explicit column list: spa_platform
// cannot write created_at (server-stamped), and target_tenant_id stays NULL (tenant-free actions;
// S1-16 adds tenant-targeted ones). No tenant table, audit_logs or outbox_events is touched.
// Errors are AuditError with a fixed message and the SQLSTATE at most; nothing is logged.
import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import {
  abortTransaction,
  DbAccessError,
  sqlStateOf,
  type Tx,
  withPlatform,
} from '../../../platform/db/index.js';
import { AuditError } from '../../audit/audit-entry.js';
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
  /** Writes the audit row in the caller's withPlatform transaction. */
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
    return insert(tx, e);
  }

  /** Failure-path events only: commits in its own transaction, outside any other one. */
  async recordStandalone(
    entry: PlatformAuditEntryOf<Standalone>,
  ): Promise<RecordedPlatformAuditEvent> {
    const e = sanitizePlatformAuditEntry(entry);
    if (!STANDALONE.has(e.action)) throw new AuditError('AUDIT_ENTRY_INVALID');
    return withPlatform((tx) => insert(tx, e));
  }
}

async function insert(tx: Tx, e: SanitizedPlatformAuditEntry): Promise<RecordedPlatformAuditEvent> {
  // Only validated ids, counts and codes reach the JSON.
  const after = e.after === null ? null : JSON.stringify(e.after);
  let rows: { id?: unknown; created_at?: unknown }[];
  try {
    ({ rows } = await tx.execute<{ id: string; created_at: string }>(sql`
      INSERT INTO platform_audit_logs (id, admin_id, action, target_tenant_id, before, after, ip,
                                       request_id)
      VALUES (${uuidv7()}::uuid, ${e.adminId}::uuid, ${e.action}, NULL, NULL, ${after}::jsonb,
              ${e.ip}::inet, ${e.requestId}::uuid)
      RETURNING id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                AS created_at`));
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    const cause = (error as { cause?: unknown } | undefined)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    throw new AuditError('AUDIT_DB_FAILED', sqlStateOf(error));
  }
  const [row] = rows;
  if (rows.length !== 1 || typeof row?.id !== 'string' || typeof row.created_at !== 'string') {
    throw new AuditError('AUDIT_DB_FAILED');
  }
  return { id: row.id, createdAt: row.created_at };
}
