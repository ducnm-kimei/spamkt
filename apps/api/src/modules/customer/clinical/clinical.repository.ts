// S3-12e (brainstorm §3.2, §3.8, §3.11; erd.md decisions 29, 31): the clinical rows of a kept
// customer's merge lineage, read in the caller's withTenant (spa_app, RLS). Envelopes come back
// sealed (the service opens them); photo rows carry metadata only. Staff names are unmasked here.
import type { ClinicalNote, ClinicalPhotoMeta, ClinicalProfile } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';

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
      ${iso(sql`n.created_at`)} AS "createdAt", ${iso(sql`n.created_at`, sql.raw('US'))} AS "at"
    FROM customer_clinical_notes n WHERE n.customer_id = ANY(${lineage}) AND ${after}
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
      ${staff(sql`f.uploaded_by`)} AS "uploadedBy", ${iso(sql`f.created_at`)} AS "createdAt"
    FROM customer_clinical_photos f WHERE f.customer_id = ANY(${lineage})
    ORDER BY f.created_at DESC, f.id DESC LIMIT ${limit}`);
  return rows;
}

/** A staff member (the consent recorder); name null when unknown. */
export async function findStaff(tx: Tx, id: string): Promise<{ id: string; name: string | null }> {
  const { rows } = await tx.execute<{ name: string }>(sql`SELECT full_name AS "name"
    FROM users WHERE id = ${id}::uuid`);
  return { id, name: rows[0]?.name ?? null };
}
