// S3-12h (Q-28 (1a)+(3a); brainstorm §3.1-3.3, §3.6, §3.7, §3.10, §3.12; US-CUS-09/10;
// permissions.md §2, §8; CLAUDE.md invariants 1, 2, 7, 8, 10): the four before/after photo routes
// over real HTTP, spa_app under RLS, against the Compose MinIO bucket spamkt-test. Four cases per
// route (customer.view ∩ customer.clinical.note, .view for the URL; one 404 body for out of scope,
// another tenant and merged; a photo of another customer named through this one), 409
// CONSENT_REQUIRED without a consent or after a withdrawal (no object, row or audit), the full
// slot -> presigned POST -> confirm flow (EXIF removed, upload key deleted, one audit row), the
// signed URL (≤ 300 s, one customer.clinical_viewed row per URL), content checks, the 50-photo cap,
// delete (row, object, audit) and response hygiene (no key outside the slot/URL answers, no-store).
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  clinicalPhotoMetaSchema,
  clinicalPhotoUploadSchema,
  clinicalPhotoUrlSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, config, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

type Reply = { status: number; text: string; headers: Record<string, unknown> };
type Slot = { uploadId: string; url: string; fields: Record<string, string>; expiresAt: string };
let w: ProfileWorld;
let s3: S3Client;
const store = (() => {
  const found = config.storage;
  if (found === undefined || found.bucket !== 'spamkt-test')
    throw new Error('clinical photo tests require tools storage bucket spamkt-test');
  return found;
})();
const bucket = store.bucket;

const base = (id: string) => `/customers/${id}/clinical/photos`;
const slotCall = (key: Key, id: string, body: unknown = { contentType: 'image/jpeg' }) =>
  request(w, key, 'POST', `${base(id)}/uploads`, body);
const confirm = (key: Key, id: string, body: unknown) => request(w, key, 'POST', base(id), body);
const urlCall = (key: Key, id: string, photoId: string) =>
  request(w, key, 'POST', `${base(id)}/${photoId}/url`, {});
const del = (key: Key, id: string, photoId: string) =>
  request(w, key, 'DELETE', `${base(id)}/${photoId}`);
const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

const prefixOf = (customerId: string) => `tenants/${w.ta}/clinical/${customerId}/`;
async function objectsUnder(customerId: string): Promise<string[]> {
  const listed = await s3.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefixOf(customerId) }),
  );
  return (listed.Contents ?? []).map((o) => o.Key ?? '').sort();
}
async function readObject(key: string): Promise<Buffer | undefined> {
  try {
    const got = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return Buffer.from(await got.Body!.transformToByteArray());
  } catch (error) {
    if ((error as { name?: string }).name === 'NoSuchKey') return undefined;
    throw error;
  }
}

async function jpegWithGps(): Promise<Buffer> {
  return sharp({ create: { width: 32, height: 16, channels: 3, background: 'green' } })
    .withExif({
      IFD0: { Copyright: 'SECRET-OWNER' },
      IFD3: { GPSLatitudeRef: 'N', GPSLongitudeRef: 'E' },
    })
    .jpeg()
    .toBuffer();
}

async function slot(key: Key, id: string, contentType = 'image/jpeg'): Promise<Slot> {
  const reply = await slotCall(key, id, { contentType });
  expect(reply.status, reply.text).toBe(201);
  expect(reply.headers['cache-control']).toBe('no-store');
  const body = json(reply.text);
  expect(Object.keys(body).sort()).toEqual(['expiresAt', 'fields', 'uploadId', 'url']);
  return clinicalPhotoUploadSchema.parse(body);
}
/** The presigned POST, sent to the internal endpoint (the policy signature does not cover it). */
async function put(s: Slot, bytes: Uint8Array): Promise<number> {
  const form = new FormData();
  for (const [n, v] of Object.entries(s.fields)) form.append(n, v);
  form.append('file', new Blob([Buffer.from(bytes)]), 'photo.jpg');
  const target = `${store.endpoint.replace(/\/$/, '')}/${bucket}`;
  return (await fetch(target, { method: 'POST', body: form })).status;
}
async function uploaded(key: Key, id: string, bytes?: Uint8Array): Promise<Slot> {
  const s = await slot(key, id);
  expect(await put(s, bytes ?? (await jpegWithGps()))).toBe(204);
  return s;
}
function created(reply: Reply) {
  expect(reply.status, reply.text).toBe(201);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.text).not.toContain('tenants/');
  return clinicalPhotoMetaSchema.parse(json(reply.text));
}

type PhotoRow = {
  id: string;
  customerId: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: string;
  kind: string;
  takenOn: string | null;
};
const photoRows = (customerId: string) =>
  inTenant<PhotoRow>(sql`SELECT id::text AS "id", customer_id::text AS "customerId",
      storage_key AS "storageKey", mime_type AS "mimeType", size_bytes AS "sizeBytes",
      uploaded_by::text AS "uploadedBy", kind, to_char(taken_on, 'YYYY-MM-DD') AS "takenOn"
    FROM customer_clinical_photos WHERE customer_id = ${customerId}::uuid ORDER BY created_at, id`);
const allPhotos = async () =>
  (await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n FROM customer_clinical_photos`))[0]!
    .n;
const audits = (action: string, customerId: string) =>
  inTenant<{ actorId: string; after: Record<string, unknown> }>(sql`SELECT actor_id AS "actorId",
      after FROM audit_logs WHERE action = ${action} AND object_id = ${customerId}::uuid
    ORDER BY created_at, id`);
const allClinicalAudits = async () =>
  (
    await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_logs
      WHERE action IN ('customer.clinical_changed', 'customer.clinical_viewed')`)
  )[0]!.n;

async function freshCustomer() {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customers (id, tenant_id, source, full_name)
    VALUES (${id}::uuid, ${w.ta}::uuid, 'manual', 'Khach anh')`);
  return id;
}
const consent = (customerId: string, status: 'granted' | 'withdrawn') =>
  inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
      text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid,
      ${customerId}::uuid, ${w.B}::uuid, 'clinical_data', ${status}, 'v1', 'staff_attested',
      ${w.actors.owner.userId}::uuid)`);
async function consented() {
  const id = await freshCustomer();
  await consent(id, 'granted');
  return id;
}
/** A photo row only (no object), as spa_app; needs a granted consent (the 0051 trigger). */
async function seedPhoto(customerId: string) {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind,
      storage_key, mime_type, size_bytes, taken_on, uploaded_by)
    VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, 'before',
      ${`tenants/${w.ta}/clinical/${customerId}/${id}.jpg`}, 'image/jpeg', 2048, NULL,
      ${w.actors.doctor.userId}::uuid)`);
  return id;
}

beforeAll(async () => {
  w = await buildProfileWorld('clinical-photos');
  s3 = new S3Client({
    endpoint: store.endpoint,
    region: store.region,
    forcePathStyle: true,
    credentials: { accessKeyId: store.accessKeyId, secretAccessKey: store.secretAccessKey() },
  });
  await consent(w.k.kB, 'granted');
}, 120_000);
afterAll(async () => {
  try {
    const keys = (
      await s3?.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `tenants/${w?.ta}/` }))
    )?.Contents;
    if (keys?.length)
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((k) => ({ Key: k.Key! })) },
        }),
      );
  } finally {
    await w?.server.app.close();
    await closeDatabase();
  }
});

describe('POST /customers/:id/clinical/photos/uploads access', () => {
  it('201 for doctor, owner, mgrB and ktvB on kB; nothing stored', async () => {
    for (const key of ['doctor', 'owner', 'mgrB', 'ktvB'] as const) {
      const s = await slot(key, w.k.kB);
      expect(s.fields.key).toBe(`${prefixOf(w.k.kB)}incoming/${s.uploadId}`);
      expect(Date.parse(s.expiresAt) - Date.now()).toBeLessThanOrEqual(301_000);
    }
    expect(await objectsUnder(w.k.kB)).toEqual([]);
  });

  it('403 for saleB; one 404 body for out of scope, another tenant, merged and malformed', async () => {
    expect(codeOf(await slotCall('saleB', w.k.kB))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await slotCall('saleB', w.k.kSale))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await slotCall('ktvB', w.k.kC),
      await slotCall('ownerT2', w.k.kB),
      await slotCall('owner', w.k.kMerged),
      await slotCall('owner', 'not-a-uuid'),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
  });

  it('400 for a content type outside jpeg/png/heic or an extra field', async () => {
    for (const body of [
      {},
      { contentType: 'image/gif' },
      { contentType: 'text/html' },
      { contentType: 'image/jpeg', key: 'x' },
    ])
      expect(codeOf(await slotCall('owner', w.k.kB, body)), JSON.stringify(body)).toBe(
        '400 BAD_REQUEST',
      );
  });
});

describe('POST /customers/:id/clinical/photos (confirm)', () => {
  it('the full flow: EXIF removed, final key, upload key deleted, one created audit', async () => {
    const id = await consented();
    const input = await jpegWithGps();
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const s = await uploaded('doctor', id, input);
    const reply = await confirm('doctor', id, {
      uploadId: s.uploadId,
      kind: 'after',
      takenOn: '2026-01-02',
    });
    const meta = created(reply);
    expect(meta).toMatchObject({
      customerId: id,
      kind: 'after',
      mimeType: 'image/jpeg',
      takenOn: '2026-01-02',
      uploadedBy: { id: w.actors.doctor.userId },
    });
    const [row] = await photoRows(id);
    expect(row).toMatchObject({
      id: meta.id,
      storageKey: `tenants/${w.ta}/clinical/${id}/${meta.id}.jpg`,
      mimeType: 'image/jpeg',
      uploadedBy: w.actors.doctor.userId,
      kind: 'after',
      takenOn: '2026-01-02',
    });
    const stored = await readObject(row!.storageKey);
    expect(stored).toBeDefined();
    expect(row!.sizeBytes).toBe(stored!.length);
    expect(meta.sizeBytes).toBe(stored!.length);
    const after = await sharp(stored!).metadata();
    expect(after.format).toBe('jpeg');
    expect(after.exif).toBeUndefined();
    expect(stored!.includes(Buffer.from('SECRET-OWNER'))).toBe(false);
    expect(await objectsUnder(id)).toEqual([row!.storageKey]);
    const changed = await audits('customer.clinical_changed', id);
    expect(changed).toEqual([
      {
        actorId: w.actors.doctor.userId,
        after: { section: 'photo', action: 'created', itemId: meta.id },
      },
    ]);
  });

  it('201 for owner, mgrB and ktvB on kB (takenOn optional)', async () => {
    const before = (await photoRows(w.k.kB)).length;
    for (const key of ['owner', 'mgrB', 'ktvB'] as const) {
      const s = await uploaded(key, w.k.kB);
      created(await confirm(key, w.k.kB, { uploadId: s.uploadId, kind: 'before' }));
    }
    const rows = await photoRows(w.k.kB);
    expect(rows).toHaveLength(before + 3);
    expect(rows.slice(-3).map((r) => r.uploadedBy)).toEqual([
      w.actors.owner.userId,
      w.actors.mgrB.userId,
      w.actors.ktvB.userId,
    ]);
    expect(rows.slice(-3).every((r) => r.takenOn === null)).toBe(true);
  });

  it('403 for saleB; one 404 body for out of scope, another tenant and merged; nothing written', async () => {
    const [photos, logs] = [await allPhotos(), await allClinicalAudits()];
    const body = { uploadId: uuidv7(), kind: 'before' };
    expect(codeOf(await confirm('saleB', w.k.kB, body))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await confirm('ktvB', w.k.kC, body),
      await confirm('ownerT2', w.k.kB, body),
      await confirm('owner', w.k.kMerged, body),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
    expect([await allPhotos(), await allClinicalAudits()]).toEqual([photos, logs]);
  });

  it('400 for an invalid body', async () => {
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      {},
      { uploadId: 'x', kind: 'before' },
      { uploadId: uuidv7(), kind: 'during' },
      { uploadId: uuidv7(), kind: 'before', takenOn: tomorrow },
      { uploadId: uuidv7(), kind: 'before', takenOn: '2026-02-30' },
      { uploadId: uuidv7(), kind: 'before', key: 'x' },
    ])
      expect(codeOf(await confirm('owner', w.k.kB, body)), JSON.stringify(body)).toBe(
        '400 BAD_REQUEST',
      );
  });

  it('415 PHOTO_INVALID for text declared as a JPEG: upload deleted, no row', async () => {
    const id = await consented();
    const s = await uploaded('owner', id, Buffer.from('plain text renamed to photo.jpg'));
    expect(await objectsUnder(id)).toHaveLength(1);
    const reply = await confirm('owner', id, { uploadId: s.uploadId, kind: 'before' });
    expect(codeOf(reply)).toBe('415 PHOTO_INVALID');
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(await objectsUnder(id)).toEqual([]);
    expect(await photoRows(id)).toEqual([]);
    expect(await audits('customer.clinical_changed', id)).toEqual([]);
  });

  it('409 PHOTO_NOT_UPLOADED before the upload and for an upload of another customer', async () => {
    const id = await consented();
    const other = await consented();
    const empty = await slot('owner', id);
    expect(codeOf(await confirm('owner', id, { uploadId: empty.uploadId, kind: 'before' }))).toBe(
      '409 PHOTO_NOT_UPLOADED',
    );
    const foreign = await uploaded('owner', other);
    expect(codeOf(await confirm('owner', id, { uploadId: foreign.uploadId, kind: 'before' }))).toBe(
      '409 PHOTO_NOT_UPLOADED',
    );
    // The other customer's upload is neither read nor removed through this customer.
    expect(await objectsUnder(other)).toEqual([`${prefixOf(other)}incoming/${foreign.uploadId}`]);
    expect(await photoRows(id)).toEqual([]);
  });
});

describe('the 50-photo cap', () => {
  it('slot 409 PHOTO_LIMIT_REACHED at 50; a confirm reaching it deletes both objects', async () => {
    const id = await consented();
    for (let i = 0; i < 49; i += 1) await seedPhoto(id);
    const s = await uploaded('owner', id);
    await seedPhoto(id);
    expect(codeOf(await slotCall('owner', id))).toBe('409 PHOTO_LIMIT_REACHED');
    expect(codeOf(await confirm('owner', id, { uploadId: s.uploadId, kind: 'before' }))).toBe(
      '409 PHOTO_LIMIT_REACHED',
    );
    expect(await objectsUnder(id)).toEqual([]);
    expect(await photoRows(id)).toHaveLength(50);
    expect(await audits('customer.clinical_changed', id)).toEqual([]);
  });
});

describe('POST /customers/:id/clinical/photos/:photoId/url', () => {
  it('200 for doctor, owner, mgrB and ktvB: ≤ 300 s, one view audit per URL', async () => {
    const photoId = await seedPhoto(w.k.kB);
    for (const key of ['doctor', 'owner', 'mgrB', 'ktvB'] as const) {
      const reply = await urlCall(key, w.k.kB, photoId);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const body = clinicalPhotoUrlSchema.parse(json(reply.text));
      expect(body.photoId).toBe(photoId);
      const url = new URL(body.url);
      expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
      expect(url.pathname).toContain(`${photoId}.jpg`);
      expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(301_000);
    }
    const viewed = (await audits('customer.clinical_viewed', w.k.kB)).filter((a) =>
      JSON.stringify(a.after).includes(photoId),
    );
    expect(viewed.map((a) => a.after)).toEqual(
      Array.from({ length: 4 }, () => ({ sections: ['photo'], itemIds: [photoId] })),
    );
    expect(viewed.map((a) => a.actorId)).toEqual(
      (['doctor', 'owner', 'mgrB', 'ktvB'] as const).map((k) => w.actors[k].userId),
    );
  });

  it('two URLs: two audit rows', async () => {
    const photoId = await seedPhoto(w.k.kB);
    for (let i = 0; i < 2; i += 1)
      expect((await urlCall('owner', w.k.kB, photoId)).status).toBe(200);
    const viewed = (await audits('customer.clinical_viewed', w.k.kB)).filter((a) =>
      JSON.stringify(a.after).includes(photoId),
    );
    expect(viewed).toHaveLength(2);
  });

  it('403 for saleB; one 404 body for out of scope, another tenant, merged, another customer’s photo and a malformed photo id; no audit', async () => {
    const photoId = await seedPhoto(w.k.kB);
    const other = await consented();
    const otherPhoto = await seedPhoto(other);
    const logs = await allClinicalAudits();
    expect(codeOf(await urlCall('saleB', w.k.kB, photoId))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await urlCall('ktvB', w.k.kC, photoId),
      await urlCall('ownerT2', w.k.kB, photoId),
      await urlCall('owner', w.k.kMerged, photoId),
      await urlCall('owner', w.k.kB, otherPhoto),
      await urlCall('owner', w.k.kB, uuidv7()),
      await urlCall('owner', w.k.kB, 'not-a-uuid'),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
    expect(await allClinicalAudits()).toBe(logs);
  });

  it('an audit failure is 500 without a URL', async () => {
    const photoId = await seedPhoto(w.k.kB);
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.clinical_viewed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      const reply = await urlCall('owner', w.k.kB, photoId);
      expect(reply.status).toBe(500);
      expect(reply.text).not.toContain('http');
      expect(reply.text).not.toContain('tenants/');
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const viewed = (await audits('customer.clinical_viewed', w.k.kB)).filter((a) =>
      JSON.stringify(a.after).includes(photoId),
    );
    expect(viewed).toEqual([]);
  });
});

describe('DELETE /customers/:id/clinical/photos/:photoId', () => {
  it('204: row, object and upload gone, one deleted audit; again 404', async () => {
    const id = await consented();
    const s = await uploaded('owner', id);
    const meta = created(await confirm('owner', id, { uploadId: s.uploadId, kind: 'before' }));
    expect(await objectsUnder(id)).toHaveLength(1);
    const reply = await del('mgrB', id, meta.id);
    expect(reply.status, reply.text).toBe(204);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.text).toBe('');
    expect(await photoRows(id)).toEqual([]);
    expect(await objectsUnder(id)).toEqual([]);
    expect(
      (await audits('customer.clinical_changed', id)).map((a) => [a.actorId, a.after]),
    ).toEqual([
      [w.actors.owner.userId, { section: 'photo', action: 'created', itemId: meta.id }],
      [w.actors.mgrB.userId, { section: 'photo', action: 'deleted', itemId: meta.id }],
    ]);
    expect(codeOf(await del('mgrB', id, meta.id))).toBe('404 NOT_FOUND');
  });

  it('204 for doctor, owner, mgrB and ktvB on kB', async () => {
    for (const key of ['doctor', 'owner', 'mgrB', 'ktvB'] as const) {
      const photoId = await seedPhoto(w.k.kB);
      expect((await del(key, w.k.kB, photoId)).status).toBe(204);
      expect((await photoRows(w.k.kB)).some((r) => r.id === photoId)).toBe(false);
    }
  });

  it('403 for saleB; one 404 body for out of scope, another tenant, merged, another customer’s photo; nothing deleted', async () => {
    const photoId = await seedPhoto(w.k.kB);
    const other = await consented();
    const otherPhoto = await seedPhoto(other);
    const [photos, logs] = [await allPhotos(), await allClinicalAudits()];
    expect(codeOf(await del('saleB', w.k.kB, photoId))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await del('ktvB', w.k.kC, photoId),
      await del('ownerT2', w.k.kB, photoId),
      await del('owner', w.k.kMerged, photoId),
      await del('owner', w.k.kB, otherPhoto),
      await del('owner', w.k.kB, 'not-a-uuid'),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
    expect([await allPhotos(), await allClinicalAudits()]).toEqual([photos, logs]);
  });
});

// S13-03b (A3): a photo may name its session (appointmentId: an appointment of the customer's merge
// lineage, checked in or later) and gets its visibility row from the owner switch
// (portal_settings.clinical_default_photos_visible; no settings row: the shared default, customer).
let sessionService: string | undefined;
let sessionSlot = 0;
async function appointmentOf(customerId: string, status = 'completed') {
  if (sessionService === undefined) {
    sessionService = uuidv7();
    await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${sessionService}::uuid, ${w.ta}::uuid, 'Treatment', 30, 0)`);
    await inTenant(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${w.ta}::uuid, ${w.B}::uuid, ${sessionService}::uuid)`);
  }
  const id = uuidv7();
  const day = `${(sessionSlot += 1)} days`;
  await inTenant(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.B}::uuid, ${sessionService}::uuid,
      ${w.actors.doctor.userId}::uuid, now() + ${day}::interval,
      now() + ${day}::interval + interval '30 minutes',
      now() + ${day}::interval + interval '30 minutes', ${status}, 'staff',
      ${w.actors.owner.userId}::uuid)`);
  return id;
}
const visibilityRows = (customerId: string) =>
  inTenant<{ itemId: string; visibility: string; updatedBy: string }>(sql`SELECT
      item_id::text AS "itemId", visibility, updated_by::text AS "updatedBy"
    FROM customer_clinical_visibility WHERE item_kind = 'photo'
      AND customer_id = ${customerId}::uuid`);
const appointmentColumn = async (photoId: string) =>
  (
    await inTenant<{ appointmentId: string | null }>(sql`SELECT appointment_id::text
      AS "appointmentId" FROM customer_clinical_photos WHERE id = ${photoId}::uuid`)
  )[0]?.appointmentId;

describe('photo session and default visibility', () => {
  it('names its appointment, also a merged child’s; the meta and the row carry it', async () => {
    const id = await consented();
    const appt = await appointmentOf(id);
    const s = await uploaded('doctor', id);
    const meta = created(
      await confirm('doctor', id, { uploadId: s.uploadId, kind: 'before', appointmentId: appt }),
    );
    expect(meta.appointmentId).toBe(appt);
    expect(await appointmentColumn(meta.id)).toBe(appt);
    const second = await uploaded('doctor', id);
    const plain = created(
      await confirm('doctor', id, {
        uploadId: second.uploadId,
        kind: 'after',
        appointmentId: null,
      }),
    );
    expect(plain.appointmentId).toBeNull();
    const child = await appointmentOf(w.k.kMerged);
    const viaChild = created(
      await confirm('owner', w.k.kB, {
        uploadId: (await uploaded('owner', w.k.kB)).uploadId,
        kind: 'before',
        appointmentId: child,
      }),
    );
    expect(viaChild.appointmentId).toBe(child);
  });

  it('404 for an unknown or another customer’s appointment, 409 SESSION_NOT_STARTED before check-in; upload gone, no row', async () => {
    const id = await consented();
    const other = await appointmentOf(await freshCustomer());
    const pending = await appointmentOf(id, 'pending');
    for (const [appointmentId, expected] of [
      [uuidv7(), '404 NOT_FOUND'],
      [other, '404 NOT_FOUND'],
      [pending, '409 SESSION_NOT_STARTED'],
    ] as const) {
      const s = await uploaded('owner', id);
      expect(
        codeOf(await confirm('owner', id, { uploadId: s.uploadId, kind: 'before', appointmentId })),
      ).toBe(expected);
    }
    expect(await photoRows(id)).toEqual([]);
    expect(await visibilityRows(id)).toEqual([]);
    expect(await objectsUnder(id)).toEqual([]);
    expect(
      codeOf(
        await confirm('owner', id, {
          uploadId: uuidv7(),
          kind: 'before',
          appointmentId: 'not-a-uuid',
        }),
      ),
    ).toBe('400 BAD_REQUEST');
  });

  it('the visibility row follows the switch: no row, false, true; meta and read agree', async () => {
    const author = w.actors.owner.userId;
    const photoVisibility = async () => {
      const id = await consented();
      const meta = created(
        await confirm('owner', id, {
          uploadId: (await uploaded('owner', id)).uploadId,
          kind: 'before',
        }),
      );
      const rows = await visibilityRows(id);
      expect(rows).toEqual([{ itemId: meta.id, visibility: meta.visibility, updatedBy: author }]);
      const read = await request(w, 'owner', 'GET', `/customers/${id}/clinical`);
      expect(json(read.text).photos).toMatchObject([{ id: meta.id, visibility: meta.visibility }]);
      return meta.visibility;
    };
    expect(await photoVisibility()).toBe('customer');
    await inTenant(sql`INSERT INTO portal_settings (tenant_id, display_name, enabled, updated_by,
        clinical_default_photos_visible)
      VALUES (${w.ta}::uuid, 'Spa', false, ${w.actors.owner.userId}::uuid, false)`);
    expect(await photoVisibility()).toBe('internal');
    await inTenant(sql`UPDATE portal_settings SET clinical_default_photos_visible = true
      WHERE tenant_id = ${w.ta}::uuid`);
    expect(await photoVisibility()).toBe('customer');
  });
});

describe('consent', () => {
  it('409 CONSENT_REQUIRED on all four routes without a consent and after a withdrawal', async () => {
    const none = await freshCustomer();
    const withdrawn = await consented();
    const kept = await seedPhoto(withdrawn);
    await consent(withdrawn, 'withdrawn');
    const [photos, logs] = [await allPhotos(), await allClinicalAudits()];
    for (const [id, photoId] of [
      [none, uuidv7()],
      [withdrawn, kept],
    ] as const) {
      const replies = [
        await slotCall('owner', id),
        await confirm('owner', id, { uploadId: uuidv7(), kind: 'before' }),
        await urlCall('owner', id, photoId),
        await del('owner', id, photoId),
      ];
      for (const reply of replies) {
        expect(codeOf(reply)).toBe('409 CONSENT_REQUIRED');
        expect(reply.headers['cache-control']).toBe('no-store');
      }
      expect(await objectsUnder(id)).toEqual([]);
    }
    expect([await allPhotos(), await allClinicalAudits()]).toEqual([photos, logs]);
    expect((await photoRows(withdrawn)).map((r) => r.id)).toEqual([kept]);
  });
});

describe('response hygiene', () => {
  it('a confirm whose audit fails: 500, no row, neither object left', async () => {
    const id = await consented();
    const s = await uploaded('owner', id);
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'customer.clinical_changed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      const reply = await confirm('owner', id, { uploadId: s.uploadId, kind: 'before' });
      expect(reply.status).toBe(500);
      expect(reply.text).not.toContain('tenants/');
    } finally {
      spy.mockRestore();
    }
    expect(await photoRows(id)).toEqual([]);
    expect(await visibilityRows(id)).toEqual([]);
    expect(await objectsUnder(id)).toEqual([]);
  });

  it('no key outside the slot and URL answers; no-store on every status; no key in the log', async () => {
    const id = await consented();
    const s = await uploaded('owner', id);
    const replies = [
      await confirm('owner', id, { uploadId: s.uploadId, kind: 'before' }),
      await confirm('owner', id, { uploadId: uuidv7(), kind: 'before' }),
      await confirm('owner', id, {}),
      await confirm('saleB', id, { uploadId: uuidv7(), kind: 'before' }),
      await confirm('ktvB', w.k.kC, { uploadId: uuidv7(), kind: 'before' }),
      await slotCall('owner', w.k.kC),
    ];
    const meta = created(replies[0]!);
    replies.push(await del('owner', id, meta.id));
    expect(replies.map((r) => r.status)).toEqual([201, 409, 400, 403, 404, 409, 204]);
    for (const reply of replies) {
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.text).not.toContain('tenants/');
    }
    expect(w.logs.join('\n')).not.toContain(`clinical/${id}`);
    expect(w.logs.join('\n')).not.toContain('X-Amz-Signature');
  });
});
