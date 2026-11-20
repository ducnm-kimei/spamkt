// S5-05a; CLAUDE.md invariants 1, 2, 3, 8. Recheck permissions and audit in the write transaction.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { type AuditContext, SHIFT_TEMPLATE_CHANGED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf } from '../booking/booking-access.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { requireShiftKey, shiftBranchCovered } from './shift-scope.js';
import * as repo from './shift-template.repository.js';

type Actor = { tenantId: string; userId: string };
type Code = (typeof SHIFT_TEMPLATE_CHANGED_FIELDS)[number];
type Warning = { code: 'OUTSIDE_OPENING_HOURS'; position: number };
const C = shared.SHIFT_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);

@Injectable()
export class ShiftTemplateService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inBranch<T>(
    actor: Actor,
    branchId: string,
    key: 'shift.manage' | 'shift.view',
    fn: (tx: Tx) => Promise<T>,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireShiftKey(p, key);
      if (!(await shiftBranchCovered(tx, actor.userId, p, branchId, key))) throw scopedNotFound();
      try {
        return await fn(tx);
      } catch (e) {
        if (repo.isNameTaken(e)) throw fail(409, C.TEMPLATE_NAME_TAKEN);
        throw e;
      }
    });
  }

  list(actor: Actor, branchId: string) {
    return this.inBranch(actor, branchId, 'shift.view', async (tx) => ({
      items: await repo.listTemplates(tx, branchId),
      suggestable: !(await repo.hasAnyTemplate(tx, branchId)),
    }));
  }

  private record(
    tx: Tx,
    actor: Actor,
    row: repo.TemplateRow,
    codes: readonly Code[],
    c?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'shift_template.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: row.id,
      after: { branchId: row.branchId, fieldCodes: [...codes], segmentCount: row.segments.length },
      ...(c === undefined ? {} : { context: c }),
    });
  }

  private async result(tx: Tx, row: repo.TemplateRow) {
    const hours = await repo.openingHoursOf(tx, row.branchId);
    const warnings: Warning[] = [];
    // Dayless templates warn only if no configured day covers the entire segment.
    // Adjacent opening intervals on a day form one continuous opening window.
    if (hours.length > 0)
      for (const [index, segment] of row.segments.entries()) {
        const covered = Array.from({ length: 7 }, (_, i) => i + 1).some((day) => {
          let until = segment.startsLocal;
          for (const h of hours.filter((h) => h.weekday === day)) {
            if (h.opensAt > until) break;
            if (h.closesAt > until) until = h.closesAt;
            if (until >= segment.endsLocal) return true;
          }
          return false;
        });
        if (!covered) warnings.push({ code: 'OUTSIDE_OPENING_HOURS', position: index + 1 });
      }
    return { ...row, warnings };
  }

  private async insert(
    tx: Tx,
    actor: Actor,
    branchId: string,
    b: shared.ShiftTemplateCreateBody,
    c?: AuditContext,
  ) {
    const metadata = await repo.insertTemplate(tx, branchId, b.name);
    await repo.replaceSegments(tx, metadata.id, branchId, b.segments);
    const row = { ...metadata, segments: b.segments };
    await this.record(tx, actor, row, SHIFT_TEMPLATE_CHANGED_FIELDS, c);
    return this.result(tx, row);
  }

  create(actor: Actor, branchId: string, raw: unknown, c?: AuditContext) {
    return this.inBranch(actor, branchId, 'shift.manage', async (tx) => {
      const parsed = shared.shiftTemplateCreateSchema.safeParse(raw);
      if (!parsed.success) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
      await repo.lockBranchTemplates(tx, branchId);
      return this.insert(tx, actor, branchId, parsed.data, c);
    });
  }

  put(actor: Actor, branchId: string, id: string, raw: unknown, c?: AuditContext) {
    return this.inBranch(actor, branchId, 'shift.manage', async (tx) => {
      const parsed = shared.shiftTemplatePutSchema.safeParse(raw);
      if (!parsed.success) throw fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const b = parsed.data;
      const current = await repo.findTemplate(tx, branchId, id, true);
      if (current === undefined) throw scopedNotFound();
      if (b.version !== current.version) throw fail(409, C.VERSION_CONFLICT);
      const codes: Code[] = [];
      if (b.name !== current.name) codes.push('name');
      if (b.status !== current.status) codes.push('status');
      if (
        b.segments.length !== current.segments.length ||
        b.segments.some(
          (s, i) =>
            s.startsLocal !== current.segments[i]?.startsLocal ||
            s.endsLocal !== current.segments[i]?.endsLocal,
        )
      )
        codes.push('segments');
      if (current.status === 'archived' && codes.some((k) => k !== 'status'))
        throw fail(422, C.TEMPLATE_ARCHIVED);
      if (codes.length === 0) return this.result(tx, current);
      const metadata = await repo.updateTemplate(tx, id, b.name, b.status, current.version);
      if (codes.includes('segments')) await repo.replaceSegments(tx, id, branchId, b.segments);
      const row = { ...metadata, segments: b.segments };
      await this.record(tx, actor, row, codes, c);
      return this.result(tx, row);
    });
  }

  suggested(actor: Actor, branchId: string, c?: AuditContext) {
    return this.inBranch(actor, branchId, 'shift.manage', async (tx) => {
      await repo.lockBranchTemplates(tx, branchId);
      const created: Awaited<ReturnType<ShiftTemplateService['insert']>>[] = [];
      if (!(await repo.hasAnyTemplate(tx, branchId)))
        for (const template of shared.SUGGESTED_SHIFT_TEMPLATES)
          created.push(
            await this.insert(
              tx,
              actor,
              branchId,
              shared.shiftTemplateCreateSchema.parse(template),
              c,
            ),
          );
      return { created };
    });
  }
}
