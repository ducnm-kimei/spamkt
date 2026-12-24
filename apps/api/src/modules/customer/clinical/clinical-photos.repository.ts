// S3-12h (brainstorm §3.2, §3.12; erd.md §13): photo rows of a kept customer's merge lineage, in the
// caller's withTenant (spa_app, RLS). The object key is for the service only, never answered.
import type { ClinicalPhotoMeta } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import type { ClinicalPhotoType } from '../../../platform/storage/clinical-storage.js';

/** Photo rows of the lineage (the cap counts the whole lineage). */
export async function countPhotos(tx: Tx, lineage: SQL): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS "n"
    FROM customer_clinical_photos f WHERE f.customer_id = ANY(${lineage})`);
  return rows[0]?.n ?? 0;
}

export type PhotoInsert = {
  id: string;
  customerId: string;
  kind: ClinicalPhotoMeta['kind'];
  storageKey: string;
  mimeType: ClinicalPhotoType;
  sizeBytes: number;
  takenOn: string | null;
  uploadedBy: string;
  appointmentId?: string | null;
};
/** What a photo insert answers: the visibility row is recorded after it. */
export type PhotoMade = Omit<ClinicalPhotoMeta, 'visibility'>;
/** Inserts one photo row; answers its metadata (staff name unmasked, no key). */
export async function insertPhoto(tx: Tx, row: PhotoInsert): Promise<PhotoMade> {
  const { rows } = await tx.execute<PhotoMade>(sql`INSERT INTO customer_clinical_photos
      (id, tenant_id, customer_id, kind, storage_key, mime_type, size_bytes, taken_on, uploaded_by,
       appointment_id)
    VALUES (${row.id}::uuid, current_setting('app.tenant_id')::uuid, ${row.customerId}::uuid,
      ${row.kind}, ${row.storageKey}, ${row.mimeType}, ${row.sizeBytes}, ${row.takenOn}::date,
      ${row.uploadedBy}::uuid, ${row.appointmentId ?? null}::uuid)
    RETURNING id::text AS "id", customer_id::text AS "customerId", kind AS "kind",
      mime_type AS "mimeType", size_bytes AS "sizeBytes",
      to_char(taken_on, 'YYYY-MM-DD') AS "takenOn",
      json_build_object('id', uploaded_by::text, 'name', (SELECT u.full_name FROM users u
        WHERE u.id = uploaded_by)) AS "uploadedBy", appointment_id::text AS "appointmentId",
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"`);
  return rows[0]!;
}

type Found = { storageKey: string; mimeType: ClinicalPhotoType; customerId: string };
/** Photo `photoId` (a valid uuid) when it belongs to the lineage; internal use only. */
export async function findPhoto(tx: Tx, lineage: SQL, photoId: string): Promise<Found | undefined> {
  const { rows } = await tx.execute<Found>(sql`SELECT f.storage_key AS "storageKey",
      f.mime_type AS "mimeType", f.customer_id::text AS "customerId"
    FROM customer_clinical_photos f
    WHERE f.id = ${photoId}::uuid AND f.customer_id = ANY(${lineage})`);
  return rows[0];
}

/** Deletes photo `photoId`; false when it was already gone. */
export async function deletePhoto(tx: Tx, photoId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ id: string }>(sql`DELETE FROM customer_clinical_photos
    WHERE id = ${photoId}::uuid RETURNING id::text AS "id"`);
  return rows.length === 1;
}
