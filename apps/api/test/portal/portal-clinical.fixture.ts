// S13-04b: seeds for the portal clinical view over bookingWorld(): packages, completed appointments,
// `auto` usages, sealed notes / photos / metrics / profile (the real CryptoService, the real
// bindings) and the two consents. Items are written by staff under RLS (withTenant); the staff
// `clinical_data` consent comes FIRST (the consent_guard trigger refuses items otherwise).
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { insertConsent } from '../../src/modules/customer/clinical/consents.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../src/platform/crypto/envelope.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { type BookingWorld, json, type PortalUser } from './portal-booking.fixture.js';

export const mark = (prefix: 'SHOW' | 'LEAK') => `${prefix}-${randomBytes(6).toString('hex')}`;

let dayOffset = 300; // far from the booking world's slots (the next 12 days)

export function clinicalSeeds(w: BookingWorld) {
  const crypto = w.f.app.get(CryptoService, { strict: false });
  const seal = async (tx: Tx, binding: string, text: string) => {
    const envelope = await crypto.encrypt(
      tx,
      w.f.ta,
      binding,
      new Sensitive(Buffer.from(text, 'utf8')),
    );
    return { envelope, keyVersion: readKeyVersion(envelope) };
  };

  const staffConsent = (
    customerId: string,
    status: 'granted' | 'withdrawn' = 'granted',
  ): Promise<string> =>
    withTenant(w.f.ta, (tx) =>
      insertConsent(tx, {
        customerId,
        branchId: w.f.branchA,
        status,
        textVersion: 'staff-v1',
        method: 'staff_attested',
        recordedBy: w.f.actors.owner.userId,
      }),
    );

  /** POST /portal/me/consents on the tenant's current label. */
  const portalConsent = async (u: PortalUser, status: 'granted' | 'withdrawn') => {
    const current = json<{ currentTextVersion: string }>(
      await w.call(u.host, 'GET', '/portal/me/consents', { cookie: u.cookie }),
    ).currentTextVersion;
    const body =
      status === 'granted'
        ? { kind: 'portal_clinical_view', status, textVersion: current }
        : { kind: 'portal_clinical_view', status };
    const reply = await w.call(u.host, 'POST', '/portal/me/consents', { cookie: u.cookie, body });
    if (reply.status !== 200) throw new Error(`portal consent ${status}: ${reply.status}`);
  };

  const pack = async (
    customerId: string,
    status: 'active' | 'cancelled' = 'active',
  ): Promise<{ id: string; itemId: string }> => {
    const id = uuid();
    const itemId = uuid();
    await asOwnerTenant(w.f.ta, async (client) => {
      await client.query(
        `INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
         VALUES ($1, $2, $3, 'Package', $4)`,
        [id, w.f.ta, customerId, w.f.actors.owner.userId],
      );
      await client.query(
        `INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, 10)`,
        [itemId, w.f.ta, id, w.f.svc],
      );
      if (status === 'cancelled')
        await client.query(
          `UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'gate test' WHERE id = $1`,
          [id],
        );
    });
    return { id, itemId };
  };

  /** A completed appointment of `customerId` on its own day (distinct days: no overlap). */
  const appointment = async (customerId: string): Promise<string> => {
    const id = uuid();
    const day = `${(dayOffset += 1)} days`;
    await withTenant(w.f.ta, (tx) =>
      tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
          performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
        VALUES (${id}::uuid, ${w.f.ta}::uuid, ${customerId}::uuid, ${w.f.branchA}::uuid,
          ${w.f.svc}::uuid, ${w.f.actors.tech.userId}::uuid, now() + ${day}::interval,
          now() + ${day}::interval + interval '30 minutes',
          now() + ${day}::interval + interval '30 minutes', 'completed', 'staff',
          ${w.f.actors.owner.userId}::uuid)`),
    );
    return id;
  };

  /** The `auto` usage of the package for `appointmentId`; returns the usage id. */
  const autoUse = async (
    pk: { id: string; itemId: string },
    appointmentId: string,
  ): Promise<string> => {
    const id = uuid();
    await asOwnerTenant(w.f.ta, (client) =>
      client.query(
        `INSERT INTO customer_package_usages
           (id, tenant_id, package_id, package_item_id, kind, appointment_id)
         VALUES ($1, $2, $3, $4, 'auto', $5)`,
        [id, w.f.ta, pk.id, pk.itemId, appointmentId],
      ),
    );
    return id;
  };

  const setVisibility = (
    tx: Tx,
    kind: 'note' | 'photo',
    itemId: string,
    customerId: string,
    visibility: 'customer' | 'internal',
  ) =>
    tx.execute(sql`INSERT INTO customer_clinical_visibility
        (tenant_id, item_kind, item_id, customer_id, visibility, updated_by)
      VALUES (${w.f.ta}::uuid, ${kind}, ${itemId}::uuid, ${customerId}::uuid, ${visibility},
        ${w.f.actors.owner.userId}::uuid)`);

  /** A note; `visibility` null = no visibility row (internal by default). */
  const seedNote = async (
    customerId: string,
    appointmentId: string | null,
    text: string,
    visibility: 'customer' | 'internal' | null,
  ): Promise<string> => {
    const id = uuid();
    await withTenant(w.f.ta, async (tx) => {
      const body = await seal(tx, `customer_clinical_notes.body_enc:${id}`, text);
      await tx.execute(sql`INSERT INTO customer_clinical_notes (id, tenant_id, customer_id,
          branch_id, kind, body_enc, key_version, author_user_id, appointment_id)
        VALUES (${id}::uuid, ${w.f.ta}::uuid, ${customerId}::uuid, ${w.f.branchA}::uuid,
          'session_note', ${body.envelope}, ${body.keyVersion},
          ${w.f.actors.tech.userId}::uuid, ${appointmentId}::uuid)`);
      if (visibility) await setVisibility(tx, 'note', id, customerId, visibility);
    });
    return id;
  };

  const seedPhoto = async (
    customerId: string,
    appointmentId: string | null,
    visibility: 'customer' | 'internal' | null,
  ): Promise<string> => {
    const id = uuid();
    await withTenant(w.f.ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind,
          storage_key, mime_type, size_bytes, uploaded_by, appointment_id)
        VALUES (${id}::uuid, ${w.f.ta}::uuid, ${customerId}::uuid, 'before',
          ${`tenants/${w.f.ta}/clinical/${customerId}/${id}.jpg`}, 'image/jpeg', 2048,
          ${w.f.actors.tech.userId}::uuid, ${appointmentId}::uuid)`);
      if (visibility) await setVisibility(tx, 'photo', id, customerId, visibility);
    });
    return id;
  };

  const seedMetrics = async (
    customerId: string,
    appointmentId: string,
    skinScore: number,
  ): Promise<string> => {
    const id = uuid();
    await withTenant(w.f.ta, async (tx) => {
      const sealed = await seal(
        tx,
        `customer_clinical_session_metrics.metrics_enc:${id}`,
        JSON.stringify({ skinScore, pigmentLevel: 'low' }),
      );
      await tx.execute(sql`INSERT INTO customer_clinical_session_metrics (id, tenant_id,
          customer_id, appointment_id, metrics_enc, key_version, recorded_by, updated_by)
        VALUES (${id}::uuid, ${w.f.ta}::uuid, ${customerId}::uuid, ${appointmentId}::uuid,
          ${sealed.envelope}, ${sealed.keyVersion}, ${w.f.actors.tech.userId}::uuid,
          ${w.f.actors.tech.userId}::uuid)`);
    });
    return id;
  };

  const seedProfile = async (customerId: string, skinCondition: string): Promise<string> => {
    const id = uuid();
    await withTenant(w.f.ta, async (tx) => {
      const sealed = await seal(
        tx,
        `customer_clinical_profiles.skin_condition_enc:${id}`,
        skinCondition,
      );
      await tx.execute(sql`INSERT INTO customer_clinical_profiles (id, tenant_id, customer_id,
          skin_condition_enc, key_version, updated_by)
        VALUES (${id}::uuid, ${w.f.ta}::uuid, ${customerId}::uuid, ${sealed.envelope},
          ${sealed.keyVersion}, ${w.f.actors.tech.userId}::uuid)`);
    });
    return id;
  };

  /** A user with both consents granted and a package. */
  const consentedUser = async () => {
    const u = await w.newUser();
    await staffConsent(u.customerId);
    await portalConsent(u, 'granted');
    return { u, pk: await pack(u.customerId) };
  };

  return {
    staffConsent,
    portalConsent,
    pack,
    appointment,
    autoUse,
    seedNote,
    seedPhoto,
    seedMetrics,
    seedProfile,
    consentedUser,
  };
}
