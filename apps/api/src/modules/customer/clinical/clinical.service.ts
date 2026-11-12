// S3-12e (Q-28 (3a); brainstorm §3.1, §3.2, §3.7-3.11; US-CUS-08/09/10; CLAUDE.md invariants 1, 2,
// 7, 8): the audited clinical reads. One tenant transaction per call (spa_app, RLS), permissions
// reloaded in it: 403 -> 404 -> 409 CONSENT_REQUIRED (clinicalCustomer, requireConsent), then the
// rows of the kept customer's merge lineage, opened by CryptoService, then exactly one
// customer.clinical_viewed row (ids only) in the same transaction before the answer leaves. An
// audit failure rolls back and answers 500 with no content. Plain text lives only in the answer.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { cutOf } from '../../chat/content-mask.js';
import { customerLineage } from '../customer-merge.repository.js';
import { permissionsOf } from '../customer.service.js';
import { clinicalCustomer, requireConsent } from './clinical-access.js';
import * as repo from './clinical.repository.js';

type Actor = { tenantId: string; userId: string };
type Staff = { id: string; name: string | null };
type Viewed = { sections: (typeof shared.CLINICAL_SECTIONS)[number][]; itemIds: string[] };
const nameOf = cutOf(200);
/** Staff names are phone-masked like every timeline name. */
const masked = (s: Staff): Staff => ({ id: s.id, name: nameOf(s.name, false) });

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
      const recordedBy = masked(await repo.findStaff(tx, consent.recordedBy));
      const itemIds = [...page.items, ...photos].map((item) => item.id);
      const sections: Viewed['sections'] = ['profile', 'notes', 'photos'];
      await this.viewed(tx, actor, keptId, { sections, itemIds }, context);
      return shared.customerClinicalSchema.parse({
        customerId: keptId,
        consent: { ...consent, recordedBy },
        profile: profiles.find((p) => p.customerId === keptId) ?? null,
        mergedProfiles: profiles.filter((p) => p.customerId !== keptId),
        notes: page.items,
        notesNextCursor: page.nextCursor,
        photos,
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
