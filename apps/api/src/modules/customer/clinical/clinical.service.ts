// S3-12e (Q-28 (3a); brainstorm §3.1, §3.2, §3.7-3.11; US-CUS-08/09/10; CLAUDE.md invariants 1, 2,
// 7, 8): the audited clinical reads. One tenant transaction per call (spa_app, RLS), permissions
// reloaded in it: 403 -> 404 -> 409 CONSENT_REQUIRED (clinicalCustomer, requireConsent), then the
// rows of the kept customer's merge lineage, opened by CryptoService, then exactly one
// customer.clinical_viewed row (ids only) in the same transaction before the answer leaves. An
// audit failure rolls back and answers 500 with no content. Plain text lives only in the answer.
// S3-12f: the clinical writes (profile edit, note). The customer row is held FOR SHARE so a consent
// change (FOR UPDATE) orders against them, and the consent is checked after that lock (the 0051
// trigger checks again). Every non-null sealed column of a profile row shares one key_version.
// One customer.clinical_changed row (ids and field names only) per write; answers carry no text.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../../platform/crypto/envelope.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext, AuditEntryOf } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { cutOf } from '../../chat/content-mask.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { customerLineage } from '../customer-merge.repository.js';
import { permissionsOf } from '../customer.service.js';
import {
  clinicalBranchCovered,
  clinicalCustomer,
  requireConsent,
  sessionAppointment,
} from './clinical-access.js';
import * as repo from './clinical.repository.js';

type Actor = { tenantId: string; userId: string };
type Staff = { id: string; name: string | null };
type Viewed = { sections: (typeof shared.CLINICAL_SECTIONS)[number][]; itemIds: string[] };
const nameOf = cutOf(200);
/** Staff names are phone-masked like every timeline name. */
const masked = (s: Staff): Staff => ({ id: s.id, name: nameOf(s.name, false) });
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
type Field = keyof repo.SealedProfile;
type Changed = NonNullable<AuditEntryOf<'customer.clinical_changed'>['after']>;
/** Body field and audit field name (column `<name>_enc`), in the CLINICAL_PROFILE_FIELDS order. */
const PROFILE_COLUMNS = [
  ['skinCondition', 'skin_condition'],
  ['allergies', 'allergies'],
  ['contraindications', 'contraindications'],
] as const;

/** The one key version of a row's sealed columns (undefined: none); mixed versions never persist. */
function commonKeyVersion(sealed: repo.SealedProfile): number | undefined {
  const versions = new Set(Object.values(sealed).flatMap((b) => (b ? [readKeyVersion(b)] : [])));
  if (versions.size > 1) throw new Error('CLINICAL_KEY_VERSION_MISMATCH');
  return [...versions][0];
}

/** The metrics of a decrypted envelope; a malformed one fails without echoing any content. */
function metricsValueOf(text: string): shared.ClinicalMetricsValue {
  try {
    return shared.clinicalMetricsValueSchema.parse(JSON.parse(text));
  } catch {
    throw new Error('CLINICAL_METRICS_UNREADABLE');
  }
}

@Injectable()
export class ClinicalService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CryptoService) private readonly crypto: CryptoService,
  ) {}

  async view(actor: Actor, id: string, context?: AuditContext): Promise<shared.CustomerClinical> {
    return withTenant(actor.tenantId, async (tx) => {
      const { keptId, consent, lineage } = await this.open(tx, actor, id);
      const page = await this.notesPage(tx, actor.tenantId, lineage);
      const photos = (await repo.listPhotoMeta(tx, lineage, shared.CLINICAL_PHOTOS_LIST_MAX)).map(
        (p) => ({ ...p, uploadedBy: masked(p.uploadedBy) }),
      );
      const open = this.opener(tx, actor.tenantId);
      const rows = await repo.findProfiles(tx, lineage);
      const profiles: shared.ClinicalProfile[] = [];
      for (const { skinConditionEnc, allergiesEnc, contraindicationsEnc, ...row } of rows) {
        const field = async (column: string, envelope: Buffer | null) =>
          envelope && open(`customer_clinical_profiles.${column}:${row.id}`, envelope);
        profiles.push({
          ...row,
          skinCondition: await field('skin_condition_enc', skinConditionEnc),
          allergies: await field('allergies_enc', allergiesEnc),
          contraindications: await field('contraindications_enc', contraindicationsEnc),
          updatedBy: masked(row.updatedBy),
        });
      }
      const metrics: shared.ClinicalMetrics[] = [];
      for (const { metricsEnc, ...row } of await repo.listMetrics(
        tx,
        lineage,
        shared.CLINICAL_METRICS_MAX,
      )) {
        const text = await open(
          `customer_clinical_session_metrics.metrics_enc:${row.id}`,
          metricsEnc,
        );
        metrics.push({ ...row, ...metricsValueOf(text), updatedBy: masked(row.updatedBy) });
      }
      const recordedBy = masked(await repo.findStaff(tx, consent.recordedBy));
      const itemIds = [...page.items, ...photos, ...metrics].map((item) => item.id);
      const sections: Viewed['sections'] = ['profile', 'notes', 'photos', 'metrics'];
      await this.viewed(tx, actor, keptId, { sections, itemIds }, context);
      return shared.customerClinicalSchema.parse({
        customerId: keptId,
        consent: { ...consent, recordedBy },
        profile: profiles.find((p) => p.customerId === keptId) ?? null,
        mergedProfiles: profiles.filter((p) => p.customerId !== keptId),
        notes: page.items,
        notesNextCursor: page.nextCursor,
        photos,
        metrics,
      });
    });
  }

  async notes(actor: Actor, id: string, rawQuery: unknown, context?: AuditContext) {
    const query = shared.clinicalNotesQuerySchema.safeParse(rawQuery ?? {});
    const raw = query.success ? query.data.cursor : undefined;
    const cursor = raw === undefined ? undefined : repo.decodeNotesCursor(raw);
    if (!query.success || (raw !== undefined && cursor === undefined))
      throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    return withTenant(actor.tenantId, async (tx) => {
      const { keptId, lineage } = await this.open(tx, actor, id);
      const page = await this.notesPage(tx, actor.tenantId, lineage, cursor);
      const itemIds = page.items.map((n) => n.id);
      await this.viewed(tx, actor, keptId, { sections: ['notes'], itemIds }, context);
      return shared.clinicalNotesPageSchema.parse(page);
    });
  }

  async patchProfile(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.ClinicalProfileWrite> {
    const parsed = shared.clinicalProfilePatchSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const body = parsed.data;
    return withTenant(actor.tenantId, async (tx) => {
      const { keptId } = await this.writable(tx, actor, id);
      await requireConsent(tx, keptId);
      const current = await repo.lockProfile(tx, keptId);
      if ((current?.version ?? 0) !== body.version)
        throw new AppException(409, shared.CLINICAL_ERROR_CODES.VERSION_CONFLICT);
      const profileId = current?.id ?? uuidv7();
      const sealed = await this.sealProfile(tx, actor.tenantId, profileId, body, current);
      // Only nulls sent and nothing left sealed: the row keeps its key version (1 for a new row).
      const keyVersion = commonKeyVersion(sealed) ?? current?.keyVersion ?? 1;
      const row = { ...sealed, id: profileId, keyVersion, updatedBy: actor.userId };
      const written =
        current === undefined
          ? await repo.insertProfile(tx, { ...row, customerId: keptId })
          : await repo.updateProfile(tx, row, body.version);
      const fields = PROFILE_COLUMNS.filter(([f]) => body[f] !== undefined).map(([, name]) => name);
      const action = current === undefined ? 'created' : 'updated';
      const after = { section: 'profile', action, itemId: profileId, fields } as const;
      await this.changed(tx, actor, keptId, after, context);
      return shared.clinicalProfileWriteSchema.parse(written);
    });
  }

  /** Creates (version 0) or edits (the version read) the metrics of one session; values never audited. */
  async putMetrics(
    actor: Actor,
    id: string,
    appointmentId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.ClinicalMetricsWrite> {
    const parsed = shared.clinicalMetricsPutSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const { version, ...value } = parsed.data;
    return withTenant(actor.tenantId, async (tx) => {
      const { keptId } = await this.writable(tx, actor, id);
      await requireConsent(tx, keptId);
      const session = await sessionAppointment(tx, keptId, appointmentId);
      // A row on a merged-away customer is updated in place (its customer_id stays).
      const current = await repo.lockMetrics(tx, session);
      if ((current?.version ?? 0) !== version)
        throw new AppException(409, shared.CLINICAL_ERROR_CODES.VERSION_CONFLICT);
      const metricsId = current?.id ?? uuidv7();
      const binding = `customer_clinical_session_metrics.metrics_enc:${metricsId}`;
      const metricsEnc = await this.seal(tx, actor.tenantId, binding, JSON.stringify(value));
      const row = { id: metricsId, metricsEnc, keyVersion: readKeyVersion(metricsEnc) };
      const sealed = { ...row, userId: actor.userId };
      const written =
        current === undefined
          ? await repo.insertMetrics(tx, { ...sealed, customerId: keptId, appointmentId: session })
          : await repo.updateMetrics(tx, sealed, version);
      await this.audit.record(tx, {
        action: 'customer.clinical_metrics_saved',
        actor: { kind: 'user', id: actor.userId },
        objectId: keptId,
        after: {
          appointmentId: session,
          metricsId,
          action: current === undefined ? 'created' : 'updated',
        },
        ...(context === undefined ? {} : { context }),
      });
      return shared.clinicalMetricsWriteSchema.parse(written);
    });
  }

  /** Shows a note or photo of the lineage to the customer in the app, or keeps it internal. */
  async setVisibility(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.ClinicalVisibilityWrite> {
    const parsed = shared.clinicalVisibilityPutSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const { itemKind, visibility } = parsed.data;
    const itemId = parsed.data.itemId.toLowerCase();
    return withTenant(actor.tenantId, async (tx) => {
      const { keptId } = await this.writable(tx, actor, id);
      await requireConsent(tx, keptId);
      const lineage = customerLineage(sql`${keptId}::uuid`);
      const customerId = await repo.itemCustomer(tx, lineage, itemKind, itemId);
      if (customerId === undefined) throw scopedNotFound();
      const from = (await repo.lockVisibility(tx, itemKind, itemId)) ?? 'internal';
      const answer = { itemKind, itemId, visibility };
      if (from === visibility)
        return shared.clinicalVisibilityWriteSchema.parse({ ...answer, changed: false });
      await repo.upsertVisibility(tx, {
        itemKind,
        itemId,
        customerId,
        visibility,
        userId: actor.userId,
      });
      await this.audit.record(tx, {
        action: 'customer.clinical_visibility_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: keptId,
        after: { itemKind, itemId, from, to: visibility },
        ...(context === undefined ? {} : { context }),
      });
      return shared.clinicalVisibilityWriteSchema.parse({ ...answer, changed: true });
    });
  }

  async addNote(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.ClinicalNoteWrite> {
    const parsed = shared.clinicalNoteCreateSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    return withTenant(actor.tenantId, (tx) =>
      this.addNoteInTx(tx, actor, id, parsed.data, undefined, context),
    );
  }

  /** The same clinical permission, consent, encryption and audit path in a caller transaction. */
  async addNoteInTx(
    tx: Tx,
    actor: Actor,
    id: string,
    rawBody: unknown,
    appointmentId?: string,
    context?: AuditContext,
  ): Promise<shared.ClinicalNoteWrite> {
    const parsed = shared.clinicalNoteCreateSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const { kind, body, branchId } = parsed.data;
    const { effective, keptId } = await this.writable(tx, actor, id);
    if (!(await clinicalBranchCovered(tx, actor.userId, effective, branchId)))
      throw scopedNotFound();
    await requireConsent(tx, keptId);
    const noteId = uuidv7();
    const binding = `customer_clinical_notes.body_enc:${noteId}`;
    const bodyEnc = await this.seal(tx, actor.tenantId, binding, body);
    const createdAt = await repo.insertNote(tx, {
      id: noteId,
      customerId: keptId,
      branchId: branchId.toLowerCase(),
      kind,
      bodyEnc,
      keyVersion: readKeyVersion(bodyEnc),
      authorUserId: actor.userId,
      ...(appointmentId === undefined ? {} : { appointmentId }),
    });
    await repo.insertDefaultVisibility(tx, {
      itemKind: 'note',
      itemId: noteId,
      customerId: keptId,
      userId: actor.userId,
    });
    const after = { section: 'note', action: 'created', itemId: noteId } as const;
    await this.changed(tx, actor, keptId, after, context);
    return shared.clinicalNoteWriteSchema.parse({ id: noteId, createdAt });
  }

  /** The sealed columns after an edit: text sealed with the newest key, null cleared, a field not
   * sent kept, resealed when its key version differs from the one just used (one per row). */
  private async sealProfile(
    tx: Tx,
    tenantId: string,
    profileId: string,
    body: Partial<Record<Field, string | null>>,
    current: repo.LockedProfile | undefined,
  ): Promise<repo.SealedProfile> {
    const binding = (name: string) => `customer_clinical_profiles.${name}_enc:${profileId}`;
    const out: repo.SealedProfile = {
      skinCondition: null,
      allergies: null,
      contraindications: null,
    };
    let fresh: number | undefined;
    for (const [field, name] of PROFILE_COLUMNS) {
      const sent = body[field];
      if (typeof sent !== 'string') continue;
      const sealed = await this.seal(tx, tenantId, binding(name), sent);
      out[field] = sealed;
      fresh = readKeyVersion(sealed);
    }
    for (const [field, name] of PROFILE_COLUMNS) {
      const kept = current?.[field] ?? null;
      if (body[field] !== undefined || kept === null) continue;
      out[field] =
        fresh === undefined || readKeyVersion(kept) === fresh
          ? kept
          : await this.crypto.encrypt(
              tx,
              tenantId,
              binding(name),
              await this.crypto.decrypt(tx, tenantId, binding(name), kept),
            );
    }
    return out;
  }

  /** Seals UTF-8 text for `binding`; the plain bytes are wiped afterwards. */
  private async seal(tx: Tx, tenantId: string, binding: string, text: string) {
    const bytes = Buffer.from(text, 'utf8');
    const boxed = new Sensitive(bytes); // holds its own copy
    bytes.fill(0);
    return this.crypto.encrypt(tx, tenantId, binding, boxed);
  }

  private changed(tx: Tx, actor: Actor, keptId: string, after: Changed, context?: AuditContext) {
    return this.audit.record(tx, {
      action: 'customer.clinical_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: keptId,
      after,
      ...(context === undefined ? {} : { context }),
    });
  }

  /** 403 -> 404 for a clinical write; the kept customer row held FOR SHARE until COMMIT. */
  private async writable(tx: Tx, actor: Actor, id: string) {
    const effective = await permissionsOf(tx, actor.userId);
    const keptId = await clinicalCustomer(
      tx,
      effective,
      actor.userId,
      id,
      'clinical.note',
      'share',
    );
    return { effective, keptId };
  }

  /** 403 -> 404 -> 409 in that order; nothing is read or audited before all three pass. */
  private async open(tx: Tx, actor: Actor, id: string) {
    const effective = await permissionsOf(tx, actor.userId);
    const keptId = await clinicalCustomer(tx, effective, actor.userId, id, 'clinical.view');
    const consent = await requireConsent(tx, keptId);
    return { keptId, consent, lineage: customerLineage(sql`${keptId}::uuid`) };
  }

  private viewed(tx: Tx, actor: Actor, keptId: string, after: Viewed, context?: AuditContext) {
    return this.audit.record(tx, {
      action: 'customer.clinical_viewed',
      actor: { kind: 'user', id: actor.userId },
      objectId: keptId,
      after: { sections: after.sections, itemIds: after.itemIds.slice(0, 200) },
      ...(context === undefined ? {} : { context }),
    });
  }

  private async notesPage(tx: Tx, tenantId: string, lineage: SQL, cursor?: repo.NotesCursor) {
    const limit = shared.CLINICAL_NOTES_PAGE;
    const rows = await repo.listNotes(tx, lineage, cursor, limit);
    const open = this.opener(tx, tenantId);
    const items: shared.ClinicalNote[] = [];
    for (const { bodyEnc, at, ...note } of rows.slice(0, limit)) {
      void at; // the cursor key only
      const body = await open(`customer_clinical_notes.body_enc:${note.id}`, bodyEnc);
      items.push({ ...note, body, author: masked(note.author) });
    }
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return { items, nextCursor: last === undefined ? null : repo.encodeNotesCursor(last) };
  }

  /** Opens envelopes (AAD = binding) to UTF-8, only while the answer is built. */
  private opener(tx: Tx, tenantId: string) {
    return async (binding: string, envelope: Buffer) => {
      const bytes = (await this.crypto.decrypt(tx, tenantId, binding, envelope)).reveal();
      try {
        return bytes.toString('utf8');
      } finally {
        bytes.fill(0);
      }
    };
  }
}
