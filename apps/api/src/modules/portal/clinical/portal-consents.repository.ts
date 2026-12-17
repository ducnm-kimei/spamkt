// S13-04a: the portal customer's consents, read and appended in the caller's withTenant (spa_app,
// RLS). Raw SQL on purpose: `consents` is append-only with column grants (no Drizzle). A portal row
// is `portal_clinical_view`, method `customer_app`, recorded_by NULL (the customer, not staff).
import type { CONSENT_STATUSES } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../../customer/customer-merge.repository.js';

export type ConsentSnapshot = {
  status: (typeof CONSENT_STATUSES)[number];
  textVersion: string;
  branchId: string;
  /** ISO 8601 UTC, millisecond precision. */
  recordedAt: string;
};
export type LatestConsents = { portal?: ConsentSnapshot; clinical?: ConsentSnapshot };

/** The newest portal_clinical_view and clinical_data consent on the customer's merge lineage. */
export async function latestConsents(tx: Tx, customerId: string): Promise<LatestConsents> {
  const { rows } = await tx.execute<ConsentSnapshot & { kind: string }>(
    sql`SELECT DISTINCT ON (k.kind) k.kind AS "kind", k.status AS "status",
      k.text_version AS "textVersion", k.branch_id::text AS "branchId",
      to_char(k.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "recordedAt"
    FROM consents k
    WHERE k.kind IN ('portal_clinical_view', 'clinical_data')
      AND k.customer_id = ANY(${customerLineage(sql`${customerId}::uuid`)})
    ORDER BY k.kind, k.created_at DESC, k.id DESC`,
  );
  const result: LatestConsents = {};
  for (const { kind, ...snapshot } of rows) {
    if (kind === 'portal_clinical_view') result.portal = snapshot;
    else if (kind === 'clinical_data') result.clinical = snapshot;
  }
  return result;
}

/** Locks the kept customer row so two consent writes of one customer are ordered; false if gone. */
export async function lockCustomer(tx: Tx, customerId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT id::text AS id FROM customers
      WHERE id = ${customerId}::uuid AND merged_into_id IS NULL FOR NO KEY UPDATE`,
  );
  return rows.length > 0;
}

/** consents.branch_id is required: the staff consent's branch, else the earliest active branch. */
export async function consentBranchId(
  tx: Tx,
  clinical: ConsentSnapshot | undefined,
): Promise<string | undefined> {
  if (clinical) return clinical.branchId;
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT id::text AS id FROM branches WHERE status = 'active'
      ORDER BY created_at, id LIMIT 1`,
  );
  return rows[0]?.id;
}

/** Appends one portal_clinical_view consent (the columns spa_app may insert); returns its id. */
export async function insertPortalConsent(
  tx: Tx,
  row: {
    customerId: string;
    branchId: string;
    status: (typeof CONSENT_STATUSES)[number];
    textVersion: string;
  },
): Promise<string> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${row.customerId}::uuid,
      ${row.branchId}::uuid, 'portal_clinical_view', ${row.status}, ${row.textVersion},
      'customer_app', NULL)`);
  return id;
}
