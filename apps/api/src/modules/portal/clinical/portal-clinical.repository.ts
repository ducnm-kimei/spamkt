// S13-04b: what the portal customer's clinical view reads, in the caller's withTenant (spa_app,
// RLS). SELECT only, listed columns only. Customer-visible items come from an INNER JOIN on
// `customer_clinical_visibility` (no row = internal, so it is never returned). Every row belongs to
// the signed-in customer's merge lineage; sealed columns are returned as envelopes for the service
// to open.
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../../customer/customer-merge.repository.js';

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const lineageOf = (customerId: string) => customerLineage(sql`${customerId}::uuid`);
const idsParam = (ids: readonly string[]) => sql`${sql.param([...ids])}::uuid[]`;

export type SessionRow = { id: string; startsAt: string };
export type NoteRow = {
  id: string;
  appointmentId: string;
  kind: 'doctor_note' | 'session_note';
  bodyEnc: Buffer;
  createdAt: string;
};
export type PhotoRow = {
  id: string;
  appointmentId: string;
  kind: 'before' | 'after';
  mimeType: string;
  storageKey: string;
  takenOn: string | null;
  createdAt: string;
};
export type MetricsRow = { id: string; appointmentId: string; metricsEnc: Buffer };
export type ProfileRow = {
  id: string;
  skinConditionEnc: Buffer | null;
  allergiesEnc: Buffer | null;
  contraindicationsEnc: Buffer | null;
  updatedAt: string;
};

/** True when the package is the customer's (merge lineage) and not cancelled. */
export async function ownedPackage(tx: Tx, customerId: string, id: string): Promise<boolean> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT p.id::text AS "id" FROM customer_packages p
      WHERE p.id = ${id}::uuid AND p.customer_id = ANY(${lineageOf(customerId)})
        AND p.status <> 'cancelled'`,
  );
  return rows.length > 0;
}

/** The package's sessions: appointments of the customer with a live `auto` usage, newest first. */
export async function packageSessions(
  tx: Tx,
  customerId: string,
  packageId: string,
  limit: number,
): Promise<SessionRow[]> {
  const { rows } = await tx.execute<SessionRow>(
    sql`SELECT a.id::text AS "id", ${iso(sql`a.starts_at`)} AS "startsAt"
    FROM customer_package_usages u
    JOIN appointments a ON a.tenant_id = u.tenant_id AND a.id = u.appointment_id
    WHERE u.package_id = ${packageId}::uuid AND u.kind = 'auto'
      AND a.customer_id = ANY(${lineageOf(customerId)})
      AND NOT EXISTS (SELECT 1 FROM customer_package_usages r
        WHERE r.tenant_id = u.tenant_id AND r.reverses_usage_id = u.id)
    ORDER BY a.starts_at DESC, a.id DESC LIMIT ${limit}`,
  );
  return rows;
}

/** Notes of those appointments the clinic marked `customer`. */
export async function visibleNotes(
  tx: Tx,
  customerId: string,
  ids: readonly string[],
  limit: number,
): Promise<NoteRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.execute<NoteRow>(
    sql`SELECT x.id::text AS "id", x.appointment_id::text AS "appointmentId", x.kind AS "kind",
      x.body_enc AS "bodyEnc", ${iso(sql`x.created_at`)} AS "createdAt"
    FROM customer_clinical_notes x
    INNER JOIN customer_clinical_visibility v ON v.tenant_id = x.tenant_id
      AND v.item_kind = 'note' AND v.item_id = x.id AND v.visibility = 'customer'
    JOIN appointments a ON a.tenant_id = x.tenant_id AND a.id = x.appointment_id
    WHERE x.customer_id = ANY(${lineageOf(customerId)}) AND x.appointment_id = ANY(${idsParam(ids)})
    ORDER BY a.starts_at DESC, a.id DESC, x.created_at, x.id LIMIT ${limit}`,
  );
  return rows;
}

/** Photos of those appointments the clinic marked `customer` (storage key: to be signed, never sent). */
export async function visiblePhotos(
  tx: Tx,
  customerId: string,
  ids: readonly string[],
  limit: number,
): Promise<PhotoRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.execute<PhotoRow>(
    sql`SELECT x.id::text AS "id", x.appointment_id::text AS "appointmentId", x.kind AS "kind",
      x.mime_type AS "mimeType", x.storage_key AS "storageKey",
      to_char(x.taken_on, 'YYYY-MM-DD') AS "takenOn", ${iso(sql`x.created_at`)} AS "createdAt"
    FROM customer_clinical_photos x
    INNER JOIN customer_clinical_visibility v ON v.tenant_id = x.tenant_id
      AND v.item_kind = 'photo' AND v.item_id = x.id AND v.visibility = 'customer'
    JOIN appointments a ON a.tenant_id = x.tenant_id AND a.id = x.appointment_id
    WHERE x.customer_id = ANY(${lineageOf(customerId)}) AND x.appointment_id = ANY(${idsParam(ids)})
    ORDER BY a.starts_at DESC, a.id DESC, x.created_at, x.id LIMIT ${limit}`,
  );
  return rows;
}

/** Session metrics of those appointments (the customer sees every score; no visibility row). */
export async function sessionMetrics(
  tx: Tx,
  customerId: string,
  ids: readonly string[],
  limit: number,
): Promise<MetricsRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.execute<MetricsRow>(
    sql`SELECT x.id::text AS "id", x.appointment_id::text AS "appointmentId",
      x.metrics_enc AS "metricsEnc"
    FROM customer_clinical_session_metrics x
    JOIN appointments a ON a.tenant_id = x.tenant_id AND a.id = x.appointment_id
    WHERE x.customer_id = ANY(${lineageOf(customerId)}) AND x.appointment_id = ANY(${idsParam(ids)})
    ORDER BY a.starts_at DESC, a.id DESC, x.created_at, x.id LIMIT ${limit}`,
  );
  return rows;
}

/** The kept customer's own skin profile (a merged-in profile is not shown); null when none. */
export async function keptProfile(tx: Tx, customerId: string): Promise<ProfileRow | undefined> {
  const { rows } = await tx.execute<ProfileRow>(
    sql`SELECT p.id::text AS "id", p.skin_condition_enc AS "skinConditionEnc",
      p.allergies_enc AS "allergiesEnc", p.contraindications_enc AS "contraindicationsEnc",
      ${iso(sql`p.updated_at`)} AS "updatedAt"
    FROM customer_clinical_profiles p WHERE p.customer_id = ${customerId}::uuid`,
  );
  return rows[0];
}
