// S3-12d (Q-28 (1a)+(3a), brainstorm §3.2, §3.4; erd.md decision 29): the clinical_data consents
// of a kept customer's merge lineage, read and appended in the caller's withTenant (spa_app, RLS).
// consents is append-only (spa_app holds SELECT and column INSERT only); a withdrawal is a new row.
import { CONSENT_HISTORY_MAX, type CONSENT_METHODS, type CONSENT_STATUSES } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../customer-merge.repository.js';

type Status = (typeof CONSENT_STATUSES)[number];
type Method = (typeof CONSENT_METHODS)[number];
export type ConsentRow = {
  id: string;
  status: Status;
  textVersion: string;
  method: Method;
  branchId: string;
  recordedById: string;
  recordedByName: string | null;
  /** ISO 8601 UTC, millisecond precision. */
  recordedAt: string;
};

/** The newest CONSENT_HISTORY_MAX clinical_data consents of `keptId`'s lineage, newest first
 * (the effective-consent order), with the recording staff member's name. */
export async function listConsents(tx: Tx, keptId: string): Promise<ConsentRow[]> {
  const { rows } = await tx.execute<ConsentRow>(sql`SELECT k.id::text AS "id", k.status AS "status",
      k.text_version AS "textVersion", k.method AS "method", k.branch_id::text AS "branchId",
      k.recorded_by::text AS "recordedById", u.full_name AS "recordedByName",
      to_char(k.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "recordedAt"
    FROM consents k
    LEFT JOIN users u ON u.tenant_id = k.tenant_id AND u.id = k.recorded_by
    WHERE k.kind = 'clinical_data' AND k.customer_id = ANY(${customerLineage(sql`${keptId}::uuid`)})
    ORDER BY k.created_at DESC, k.id DESC LIMIT ${CONSENT_HISTORY_MAX}`);
  return rows;
}

/** Appends one clinical_data consent (the columns spa_app may insert); returns its id. */
export async function insertConsent(
  tx: Tx,
  row: {
    customerId: string;
    branchId: string;
    status: Status;
    textVersion: string;
    method: Method;
    recordedBy: string;
  },
): Promise<string> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${row.customerId}::uuid,
      ${row.branchId}::uuid, 'clinical_data', ${row.status}, ${row.textVersion}, ${row.method},
      ${row.recordedBy}::uuid)`);
  return id;
}
