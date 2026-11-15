// S4-05e; US-BKG-03; permissions.md §7.2 item 3; CLAUDE.md invariants 1, 2, 8. Staff skills per
// branch: booking.settings over :branchId (403; outside the scope: 404), no user.manage needed.
// PUT replaces the flag, the status and the skill list in one transaction; locks go services
// first, then the performer row (migration 0054). Audit: ids and codes only.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext, STAFF_SKILL_CHANGED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './booking-access.js';
import * as repo from './staff-skills.repository.js';
import { isNotQualified } from './services.repository.js';

type Actor = { tenantId: string; userId: string };
type Code = (typeof STAFF_SKILL_CHANGED_FIELDS)[number];
const C = shared.BOOKING_CONFIG_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);

@Injectable()
export class StaffSkillsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inBranch<T>(actor: Actor, branchId: string, fn: (tx: Tx) => Promise<T>) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await access.effectiveOf(tx, actor.userId);
      access.requireAny(p, ['booking.settings']);
      if (!(await access.branchCovered(tx, actor.userId, p, branchId, false)))
        throw scopedNotFound();
      return fn(tx);
    });
  }

  list(actor: Actor, branchId: string) {
    return this.inBranch(actor, branchId, async (tx) => ({
      items: await repo.listPerformers(tx, branchId),
    }));
  }

  async put(actor: Actor, branchId: string, userId: string, raw: unknown, c?: AuditContext) {
    return this.inBranch(actor, branchId, async (tx) => {
      const parsed = shared.staffSkillsPutSchema.safeParse(raw);
      if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const b = parsed.data;
      if (!access.isUuid(userId) || !(await repo.isEligible(tx, branchId, userId)))
        throw fail(422, C.PERFORMER_NOT_ELIGIBLE);
      const current = await repo.currentSkills(tx, branchId, userId);
      const wanted = new Set(b.serviceIds);
      const had = new Set(current);
      const active = await repo.lockServices(tx, [...new Set([...wanted, ...had])]);
      const was = await repo.lockPerformer(tx, branchId, userId);
      // Re-read under the performer lock: a concurrent PUT may have changed the list.
      const nowHad = new Set(await repo.currentSkills(tx, branchId, userId));
      const removed = [...nowHad].filter((id) => !wanted.has(id));
      const added = b.serviceIds.filter((id) => !nowHad.has(id));
      // Existing skills survive archival; only newly assigned services must be active.
      if (added.some((id) => !active.has(id))) throw fail(422, C.SERVICE_NOT_FOUND);
      const codes: Code[] = [];
      if (was.isDoctor !== b.isDoctor) codes.push('is_doctor');
      if (was.status !== b.status) codes.push('status');
      if (removed.length + added.length > 0) codes.push('services');
      try {
        await repo.removeSkills(tx, branchId, userId, removed);
        if (codes.includes('is_doctor') || codes.includes('status'))
          await repo.updatePerformer(tx, branchId, userId, b.isDoctor, b.status);
        await repo.addSkills(tx, branchId, userId, added);
      } catch (e) {
        if (isNotQualified(e)) throw fail(422, C.PERFORMER_NOT_QUALIFIED);
        throw e;
      }
      if (codes.length > 0)
        await this.audit.record(tx, {
          action: 'staff_skill.changed',
          actor: { kind: 'user', id: actor.userId },
          objectId: userId,
          after: {
            branchId,
            fieldCodes: codes,
            isDoctor: b.isDoctor,
            status: b.status,
            addedServiceIds: added,
            removedServiceIds: removed,
          },
          ...(c === undefined ? {} : { context: c }),
        });
      return { userId, isDoctor: b.isDoctor, status: b.status, serviceIds: [...b.serviceIds] };
    });
  }
}
