// S3-12e (brainstorm §3.2, §3.8, §3.11; erd.md decisions 29, 31): the clinical rows of a kept
// customer's merge lineage, read in the caller's withTenant (spa_app, RLS). Envelopes come back
// sealed (the service opens them); photo rows carry metadata only. Staff names are unmasked here.
// S3-12f: the profile write (locked, optimistic version) and the append-only note insert.
import {
  CLINICAL_DEFAULT_VISIBILITY,
  CLINICAL_ERROR_CODES,
  type CLINICAL_ITEM_KINDS,
  type CLINICAL_NOTE_KINDS,
  type ClinicalMetrics,
  type ClinicalNote,
  type ClinicalPhotoMeta,
  type ClinicalProfile,
  type ClinicalVisibilityPut,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';

/** The notes keyset: a microsecond UTC instant and the note id. */
export type NotesCursor = { at: string; id: string };
const cursorSchema = z.strictObject({
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  id: z.uuid(),
});
export const encodeNotesCursor = (c: NotesCursor) =>
  Buffer.from(JSON.stringify({ at: c.at, id: c.id })).toString('base64url');
/** undefined: not base64url JSON of a real instant and a uuid (400). */
export function decodeNotesCursor(cursor: string): NotesCursor | undefined {
  try {
    const c = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    const ms = `${c.at.slice(0, 23)}Z`;
    return new Date(ms).toISOString() === ms ? { at: c.at, id: c.id.toLowerCase() } : undefined;
  } catch {
    return undefined;
  }
}

const iso = (column: SQL, precision = sql.raw('MS')) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.${precision}"Z"')`;
const staff = (id: SQL) => sql`json_build_object('id', ${id}::text, 'name', (SELECT u.full_name
  FROM users u WHERE u.id = ${id}))`;

export type ProfileRow = Omit<
  ClinicalProfile,
  'skinCondition' | 'allergies' | 'contraindications'
> &
  Record<'skinConditionEnc' | 'allergiesEnc' | 'contraindicationsEnc', Buffer | null>;
/** Every clinical profile of the lineage (one per customer), newest edit first. */
export async function findProfiles(tx: Tx, lineage: SQL): Promise<ProfileRow[]> {
  const { rows } = await tx.execute<ProfileRow>(sql`SELECT p.id::text AS "id",
      p.customer_id::text AS "customerId", p.version AS "version",
      p.skin_condition_enc AS "skinConditionEnc", p.allergies_enc AS "allergiesEnc",
      p.contraindications_enc AS "contraindicationsEnc", ${staff(sql`p.updated_by`)} AS "updatedBy",
      ${iso(sql`p.updated_at`)} AS "updatedAt"
    FROM customer_clinical_profiles p WHERE p.customer_id = ANY(${lineage})
    ORDER BY p.updated_at DESC, p.id DESC`);
  return rows;
}

// The item's visibility to the customer: no row means internal (S13-03b).
const VISIBILITY_JOIN = (alias: string, kind: 'note' | 'photo') =>
  sql.raw(`LEFT JOIN customer_clinical_visibility v ON v.tenant_id = ${alias}.tenant_id
      AND v.item_kind = '${kind}' AND v.item_id = ${alias}.id`);

export type NoteRow = Omit<ClinicalNote, 'body'> & { bodyEnc: Buffer; at: string };
/** Up to `limit + 1` notes of the lineage after `cursor`, newest first (created_at, id DESC). */
export async function listNotes(
  tx: Tx,
  lineage: SQL,
  cursor: NotesCursor | undefined,
  limit: number,
): Promise<NoteRow[]> {
  const after =
    cursor === undefined
      ? sql`true`
      : sql`(n.created_at, n.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`;
  const { rows } = await tx.execute<NoteRow>(sql`SELECT n.id::text AS "id",
      n.customer_id::text AS "customerId", n.kind AS "kind", n.body_enc AS "bodyEnc",
      n.branch_id::text AS "branchId", ${staff(sql`n.author_user_id`)} AS "author",
      n.appointment_id::text AS "appointmentId", COALESCE(v.visibility, 'internal') AS "visibility",
      ${iso(sql`n.created_at`)} AS "createdAt", ${iso(sql`n.created_at`, sql.raw('US'))} AS "at"
    FROM customer_clinical_notes n ${VISIBILITY_JOIN('n', 'note')} WHERE n.customer_id = ANY(${lineage}) AND ${after}
    ORDER BY n.created_at DESC, n.id DESC LIMIT ${limit + 1}`);
  return rows;
}

/** The newest `limit` photo rows of the lineage: metadata only, never the object key. */
export async function listPhotoMeta(
  tx: Tx,
  lineage: SQL,
  limit: number,
): Promise<ClinicalPhotoMeta[]> {
  const { rows } = await tx.execute<ClinicalPhotoMeta>(sql`SELECT f.id::text AS "id",
      f.customer_id::text AS "customerId", f.kind AS "kind", f.mime_type AS "mimeType",
      f.size_bytes AS "sizeBytes", to_char(f.taken_on, 'YYYY-MM-DD') AS "takenOn",
      ${staff(sql`f.uploaded_by`)} AS "uploadedBy", f.appointment_id::text AS "appointmentId",
      COALESCE(v.visibility, 'internal') AS "visibility", ${iso(sql`f.created_at`)} AS "createdAt"
    FROM customer_clinical_photos f ${VISIBILITY_JOIN('f', 'photo')} WHERE f.customer_id = ANY(${lineage})
    ORDER BY f.created_at DESC, f.id DESC LIMIT ${limit}`);
  return rows;
}

/** A staff member (the consent recorder); name null when unknown. */
export async function findStaff(tx: Tx, id: string): Promise<{ id: string; name: string | null }> {
  const { rows } = await tx.execute<{ name: string }>(sql`SELECT full_name AS "name"
    FROM users WHERE id = ${id}::uuid`);
  return { id, name: rows[0]?.name ?? null };
}

/** The sealed profile columns (one key_version for the whole row). */
export type SealedProfile = Record<
  'skinCondition' | 'allergies' | 'contraindications',
  Buffer | null
>;
export type LockedProfile = SealedProfile & { id: string; version: number; keyVersion: number };
const versionConflict = () => new AppException(409, CLINICAL_ERROR_CODES.VERSION_CONFLICT);
export type ProfileWritten = { id: string; version: number; updatedAt: string };

/** The kept customer's own profile, locked FOR UPDATE until COMMIT; undefined without one. */
export async function lockProfile(tx: Tx, keptId: string): Promise<LockedProfile | undefined> {
  const { rows } = await tx.execute<LockedProfile>(sql`SELECT p.id::text AS "id",
      p.version AS "version", p.key_version AS "keyVersion",
      p.skin_condition_enc AS "skinCondition", p.allergies_enc AS "allergies",
      p.contraindications_enc AS "contraindications"
    FROM customer_clinical_profiles p WHERE p.customer_id = ${keptId}::uuid FOR UPDATE`);
  return rows[0];
}

/** Inserts the first profile of `customerId` (version 1); a concurrent first one: VERSION_CONFLICT. */
export async function insertProfile(
  tx: Tx,
  row: SealedProfile & { id: string; customerId: string; keyVersion: number; updatedBy: string },
): Promise<ProfileWritten> {
  const { rows } = await tx.execute<ProfileWritten>(sql`INSERT INTO customer_clinical_profiles
      (id, tenant_id, customer_id, skin_condition_enc, allergies_enc, contraindications_enc,
       key_version, updated_by)
    VALUES (${row.id}::uuid, current_setting('app.tenant_id')::uuid, ${row.customerId}::uuid,
      ${row.skinCondition}, ${row.allergies}, ${row.contraindications}, ${row.keyVersion},
      ${row.updatedBy}::uuid)
    ON CONFLICT ON CONSTRAINT customer_clinical_profiles_customer_key DO NOTHING
    RETURNING id::text AS "id", version AS "version", ${iso(sql`updated_at`)} AS "updatedAt"`);
  if (rows[0] === undefined) throw versionConflict();
  return rows[0];
}

/** Rewrites every sealed column of profile `row.id` at `expectedVersion` (else VERSION_CONFLICT),
 * bumping the version and stamping the editor. */
export async function updateProfile(
  tx: Tx,
  row: SealedProfile & { id: string; keyVersion: number; updatedBy: string },
  expectedVersion: number,
): Promise<ProfileWritten> {
  const { rows } = await tx.execute<ProfileWritten>(sql`UPDATE customer_clinical_profiles
    SET skin_condition_enc = ${row.skinCondition}, allergies_enc = ${row.allergies},
      contraindications_enc = ${row.contraindications}, key_version = ${row.keyVersion},
      version = version + 1, updated_at = now(), updated_by = ${row.updatedBy}::uuid
    WHERE id = ${row.id}::uuid AND version = ${expectedVersion}
    RETURNING id::text AS "id", version AS "version", ${iso(sql`updated_at`)} AS "updatedAt"`);
  if (rows[0] === undefined) throw versionConflict();
  return rows[0];
}

/** Appends one clinical note (optionally linked to an appointment); returns its creation instant (ISO 8601 UTC, ms). */
export async function insertNote(
  tx: Tx,
  row: {
    id: string;
    customerId: string;
    branchId: string;
    kind: (typeof CLINICAL_NOTE_KINDS)[number];
    bodyEnc: Buffer;
    keyVersion: number;
    authorUserId: string;
    appointmentId?: string;
  },
): Promise<string> {
  const { rows } = await tx.execute<{ createdAt: string }>(sql`INSERT INTO customer_clinical_notes
      (id, tenant_id, customer_id, branch_id, kind, body_enc, key_version, author_user_id,
       appointment_id)
    VALUES (${row.id}::uuid, current_setting('app.tenant_id')::uuid, ${row.customerId}::uuid,
      ${row.branchId}::uuid, ${row.kind}, ${row.bodyEnc}, ${row.keyVersion},
      ${row.authorUserId}::uuid, ${row.appointmentId ?? null}::uuid)
    RETURNING ${iso(sql`created_at`)} AS "createdAt"`);
  return rows[0]!.createdAt;
}

// S13-03b: one appointment's encrypted session metrics (one row per appointment, optimistic version).
export type MetricsRow = Omit<ClinicalMetrics, 'skinScore' | 'pigmentLevel'> & {
  metricsEnc: Buffer;
};
/** The newest `limit` metrics rows of the lineage, sealed (the service opens them). */
export async function listMetrics(tx: Tx, lineage: SQL, limit: number): Promise<MetricsRow[]> {
  const { rows } = await tx.execute<MetricsRow>(sql`SELECT m.id::text AS "id",
      m.customer_id::text AS "customerId", m.appointment_id::text AS "appointmentId",
      m.version AS "version", m.metrics_enc AS "metricsEnc", ${staff(sql`m.updated_by`)} AS "updatedBy",
      ${iso(sql`m.updated_at`)} AS "updatedAt"
    FROM customer_clinical_session_metrics m WHERE m.customer_id = ANY(${lineage})
    ORDER BY m.updated_at DESC, m.id DESC LIMIT ${limit}`);
  return rows;
}

export type LockedMetrics = { id: string; customerId: string; version: number };
/** The metrics row of `appointmentId`, locked FOR UPDATE until COMMIT; undefined without one. */
export async function lockMetrics(
  tx: Tx,
  appointmentId: string,
): Promise<LockedMetrics | undefined> {
  const { rows } = await tx.execute<LockedMetrics>(sql`SELECT m.id::text AS "id",
      m.customer_id::text AS "customerId", m.version AS "version"
    FROM customer_clinical_session_metrics m
    WHERE m.appointment_id = ${appointmentId}::uuid FOR UPDATE`);
  return rows[0];
}

export type MetricsSealed = { id: string; metricsEnc: Buffer; keyVersion: number; userId: string };
/** First metrics of an appointment (version 1); a concurrent first one: VERSION_CONFLICT. */
export async function insertMetrics(
  tx: Tx,
  row: MetricsSealed & { customerId: string; appointmentId: string },
): Promise<ProfileWritten> {
  const { rows } =
    await tx.execute<ProfileWritten>(sql`INSERT INTO customer_clinical_session_metrics
      (id, tenant_id, customer_id, appointment_id, metrics_enc, key_version, recorded_by, updated_by)
    VALUES (${row.id}::uuid, current_setting('app.tenant_id')::uuid, ${row.customerId}::uuid,
      ${row.appointmentId}::uuid, ${row.metricsEnc}, ${row.keyVersion}, ${row.userId}::uuid,
      ${row.userId}::uuid)
    ON CONFLICT ON CONSTRAINT customer_clinical_session_metrics_appointment_key DO NOTHING
    RETURNING id::text AS "id", version AS "version", ${iso(sql`updated_at`)} AS "updatedAt"`);
  if (rows[0] === undefined) throw versionConflict();
  return rows[0];
}

/** Rewrites the sealed metrics of `row.id` at `expectedVersion` (else VERSION_CONFLICT). */
export async function updateMetrics(
  tx: Tx,
  row: MetricsSealed,
  expectedVersion: number,
): Promise<ProfileWritten> {
  const { rows } = await tx.execute<ProfileWritten>(sql`UPDATE customer_clinical_session_metrics
    SET metrics_enc = ${row.metricsEnc}, key_version = ${row.keyVersion}, version = version + 1,
      updated_at = now(), updated_by = ${row.userId}::uuid
    WHERE id = ${row.id}::uuid AND version = ${expectedVersion}
    RETURNING id::text AS "id", version AS "version", ${iso(sql`updated_at`)} AS "updatedAt"`);
  if (rows[0] === undefined) throw versionConflict();
  return rows[0];
}

type ItemKind = (typeof CLINICAL_ITEM_KINDS)[number];
type Visibility = ClinicalVisibilityPut['visibility'];
const ITEM_TABLE = { note: 'customer_clinical_notes', photo: 'customer_clinical_photos' } as const;

/** The customer a note or photo of the lineage belongs to; undefined when not of the lineage. */
export async function itemCustomer(
  tx: Tx,
  lineage: SQL,
  kind: ItemKind,
  itemId: string,
): Promise<string | undefined> {
  const { rows } = await tx.execute<{ customerId: string }>(sql`SELECT i.customer_id::text
      AS "customerId" FROM ${sql.raw(ITEM_TABLE[kind])} i
    WHERE i.id = ${itemId}::uuid AND i.customer_id = ANY(${lineage})`);
  return rows[0]?.customerId;
}

/** The item's stored visibility, locked FOR UPDATE until COMMIT; undefined without a row. */
export async function lockVisibility(
  tx: Tx,
  kind: ItemKind,
  itemId: string,
): Promise<Visibility | undefined> {
  const { rows } = await tx.execute<{ visibility: Visibility }>(sql`SELECT v.visibility
      AS "visibility" FROM customer_clinical_visibility v
    WHERE v.item_kind = ${kind} AND v.item_id = ${itemId}::uuid FOR UPDATE`);
  return rows[0]?.visibility;
}

/** Sets the item's visibility (insert, or update the existing row; its customer stays). */
export async function upsertVisibility(
  tx: Tx,
  row: {
    itemKind: ItemKind;
    itemId: string;
    customerId: string;
    visibility: Visibility;
    userId: string;
  },
): Promise<void> {
  await tx.execute(sql`INSERT INTO customer_clinical_visibility
      (tenant_id, item_kind, item_id, customer_id, visibility, updated_by)
    VALUES (current_setting('app.tenant_id')::uuid, ${row.itemKind}, ${row.itemId}::uuid,
      ${row.customerId}::uuid, ${row.visibility}, ${row.userId}::uuid)
    ON CONFLICT (tenant_id, item_kind, item_id) DO UPDATE
    SET visibility = EXCLUDED.visibility, updated_by = EXCLUDED.updated_by, updated_at = now()`);
}

/** The visibility row of a note or photo just recorded, from the tenant's portal default switch
 * (no settings row: the shared default). Answers the stored visibility. */
export async function insertDefaultVisibility(
  tx: Tx,
  row: { itemKind: ItemKind; itemId: string; customerId: string; userId: string },
): Promise<Visibility> {
  const column = sql.raw(
    row.itemKind === 'photo' ? 'clinical_default_photos_visible' : 'clinical_default_notes_visible',
  );
  const fallback =
    row.itemKind === 'photo'
      ? CLINICAL_DEFAULT_VISIBILITY.photos
      : CLINICAL_DEFAULT_VISIBILITY.notes;
  const { rows } = await tx.execute<{
    visibility: Visibility;
  }>(sql`INSERT INTO customer_clinical_visibility
      (tenant_id, item_kind, item_id, customer_id, visibility, updated_by)
    SELECT current_setting('app.tenant_id')::uuid, ${row.itemKind}::text, ${row.itemId}::uuid,
      ${row.customerId}::uuid,
      CASE WHEN COALESCE((SELECT s.${column} FROM portal_settings s), ${fallback}::boolean)
        THEN 'customer' ELSE 'internal' END, ${row.userId}::uuid
    RETURNING visibility AS "visibility"`);
  return rows[0]!.visibility;
}
