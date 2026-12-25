// S6-07a; CLAUDE.md invariants 1, 2, 3, 8. Permissions, plan and scope are rechecked in the transaction.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { type AuditContext, SEGMENT_CHANGED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf } from '../booking/booking-access.js';
import { decodeInboxCursor } from '../chat/inbox-cursor.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import {
  campaignBranchCovered,
  requireCampaignCreate,
  requireCampaignEnabled,
  segmentScopeWhere,
} from './campaign-scope.js';
import { requireListedCustomersVisible } from './segment-customers.js';
import * as repo from './segment.repository.js';

type Actor = { tenantId: string; userId: string };
type Code = (typeof SEGMENT_CHANGED_FIELDS)[number];
type Change = 'created' | 'updated' | 'archived' | 'restored';
const C = shared.SEGMENT_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);
const badRequest = () => fail(400, shared.API_ERROR_CODES.BAD_REQUEST);

function validFilter(version: number, raw: unknown): shared.SegmentFilter {
  const parsed = shared.parseSegmentFilter(version, raw);
  if (!parsed.ok) throw badRequest();
  return parsed.filter;
}

@Injectable()
export class SegmentService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private run<T>(
    actor: Actor,
    fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>,
  ): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireCampaignCreate(p);
      await requireCampaignEnabled(tx);
      try {
        return await fn(tx, p);
      } catch (e) {
        if (repo.isNameTaken(e)) throw fail(409, C.SEGMENT_NAME_TAKEN);
        throw e;
      }
    });
  }

  private record(
    tx: Tx,
    actor: Actor,
    row: repo.SegmentRow,
    change: Change,
    codes: readonly Code[],
    c?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'segment.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: row.id,
      after: { change, branchId: row.branchId, fieldCodes: [...codes] },
      ...(c === undefined ? {} : { context: c }),
    });
  }

  list(actor: Actor, raw: unknown) {
    return this.run(actor, async (tx, p) => {
      const q = shared.segmentListQuerySchema.safeParse(raw);
      if (!q.success) throw badRequest();
      const after = q.data.cursor === undefined ? undefined : decodeInboxCursor(q.data.cursor);
      if (q.data.cursor !== undefined && after === undefined) throw badRequest();
      return repo.listSegments(
        tx,
        segmentScopeWhere(p, actor.userId),
        q.data.status,
        q.data.limit,
        after,
      );
    });
  }

  get(actor: Actor, id: string) {
    return this.run(actor, async (tx, p) => {
      const row = await repo.findSegment(tx, segmentScopeWhere(p, actor.userId), id, false);
      if (row === undefined) throw scopedNotFound();
      return row;
    });
  }

  create(actor: Actor, raw: unknown, c?: AuditContext) {
    return this.run(actor, async (tx, p) => {
      const parsed = shared.segmentCreateSchema.safeParse(raw);
      if (!campaignBranchCovered(p, parsed.success ? parsed.data.branchId : null)) {
        // A malformed body only becomes a 400 once the caller could have reached some scope.
        if (!parsed.success && shared.scopeOf(p, 'campaign.create') !== undefined)
          throw badRequest();
        throw scopedNotFound();
      }
      if (!parsed.success) throw badRequest();
      const b = parsed.data;
      if (b.branchId !== null && !(await repo.branchActive(tx, b.branchId))) throw scopedNotFound();
      const filter = validFilter(b.filterVersion, b.filter);
      if (filter.importId !== undefined) throw badRequest(); // made by SegmentUploadService only
      await requireListedCustomersVisible(tx, p, actor.userId, filter);
      const row = await repo.insertSegment(tx, actor.userId, { ...b, filter });
      await this.record(tx, actor, row, 'created', ['name', ...(Object.keys(filter) as Code[])], c);
      return row;
    });
  }

  patch(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    return this.run(actor, async (tx, p) => {
      const current = await repo.findSegment(tx, segmentScopeWhere(p, actor.userId), id, true);
      if (current === undefined) throw scopedNotFound();
      const parsed = shared.segmentPatchSchema.safeParse(raw);
      if (!parsed.success) throw badRequest();
      const b = parsed.data;
      if (b.version !== current.version) throw fail(409, C.VERSION_CONFLICT);
      const oldFilter = validFilter(current.filterVersion, current.filter);
      const filter = b.filter === undefined ? oldFilter : validFilter(b.filterVersion!, b.filter);
      if (filter.importId !== oldFilter.importId) throw badRequest();
      if (b.filter !== undefined) await requireListedCustomersVisible(tx, p, actor.userId, filter);
      const codes: Code[] = [
        ...(b.name !== undefined && b.name !== current.name ? (['name'] as const) : []),
        ...(b.status !== undefined && b.status !== current.status ? (['status'] as const) : []),
        ...(shared.changedFilterFields(oldFilter, filter) as Code[]),
      ];
      if (codes.length === 0) return current;
      if (await repo.segmentInUse(tx, id)) throw fail(409, C.SEGMENT_IN_USE);
      const status = b.status ?? current.status;
      if (
        status === 'active' &&
        current.status === 'archived' &&
        current.branchId !== null &&
        !(await repo.branchActive(tx, current.branchId))
      )
        throw scopedNotFound();
      const row = await repo.updateSegment(tx, id, current.version, {
        name: b.name ?? current.name,
        filter,
        filterVersion: b.filterVersion ?? current.filterVersion,
        status,
      });
      if (row === undefined) throw fail(409, C.VERSION_CONFLICT);
      const change: Change =
        status === current.status ? 'updated' : status === 'archived' ? 'archived' : 'restored';
      await this.record(tx, actor, row, change, codes, c);
      return row;
    });
  }
}
