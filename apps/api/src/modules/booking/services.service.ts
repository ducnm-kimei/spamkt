// S4-05c; US-BKG-01; permissions.md §7.2 item 3; brainstorm "Điểm chưa rõ" 1, 2, 7; CLAUDE.md
// invariants 1, 2, 3, 8. One withTenant per call, permissions re-read in it. Catalogue: read
// with booking.settings / appointment.view / appointment.create (any scope), written with
// booking.settings `all`; per-branch rows with booking.settings over the branch. Each change is
// audited in the same transaction with ids and column codes only (never a name, description or
// category); an unchanged write is not audited and returns the current row.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext, SERVICE_CHANGED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './booking-access.js';
import * as repo from './services.repository.js';

type Actor = { tenantId: string; userId: string };
type Fields = repo.ServiceFields & { status: repo.ServiceRow['status'] };
type Column = (typeof SERVICE_CHANGED_FIELDS)[number];
const C = shared.BOOKING_CONFIG_ERROR_CODES;
const fail = (status: number, code: shared.BookingConfigErrorCode) =>
  new AppException(status, code);
const SETTINGS = 'booking.settings';
/** Column code of each editable field, in audit order. */
const COLUMN: Record<keyof Fields, Column> = {
  name: 'name',
  category: 'category',
  description: 'description',
  durationMinutes: 'duration_minutes',
  cleanupMinutes: 'cleanup_minutes',
  priceVnd: 'price_vnd',
  requiresDoctor: 'requires_doctor',
  resourceKind: 'resource_kind',
  sortOrder: 'sort_order',
  status: 'status',
};
const BRANCH_COLUMN = {
  enabled: 'branch_enabled',
  durationMinutes: 'branch_duration_minutes',
  cleanupMinutes: 'branch_cleanup_minutes',
} as const satisfies Record<string, Column>;
const includeArchivedSchema = z.enum(['true', 'false']).optional();

function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  return result.data;
}
const changedKeys = <T extends object>(a: T, b: T) =>
  (Object.keys(a) as (keyof T)[]).filter((k) => a[k] !== b[k]);
const toService = (row: repo.ServiceRow) => shared.serviceSchema.parse(row);
const fieldsOf = (row: repo.ServiceRow): Fields =>
  Object.fromEntries((Object.keys(COLUMN) as (keyof Fields)[]).map((k) => [k, row[k]])) as Fields;
/** Name taken (409) and the doctor-only trigger (422); anything else is rethrown. */
const mapped = (e: unknown) => {
  if (repo.isNameTaken(e)) throw fail(409, C.SERVICE_NAME_TAKEN);
  if (repo.isNotQualified(e)) throw fail(422, C.PERFORMER_NOT_QUALIFIED);
  throw e;
};

export type BranchServiceItem = {
  service: shared.BookingService;
  enabled: boolean;
  durationMinutes: number | null;
  cleanupMinutes: number | null;
  effectiveDurationMinutes: number;
  effectiveCleanupMinutes: number;
};

@Injectable()
export class ServicesService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inTenant<T>(actor: Actor, fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>) {
    return withTenant(actor.tenantId, async (tx) =>
      fn(tx, await access.effectiveOf(tx, actor.userId)),
    );
  }

  async list(actor: Actor, rawIncludeArchived: unknown) {
    const includeArchived = parsed(includeArchivedSchema, rawIncludeArchived) === 'true';
    const rows = await this.inTenant(actor, (tx, p) => {
      access.requireAny(p, access.CATALOGUE_READERS);
      return repo.listServices(tx, includeArchived);
    });
    return { items: rows.map(toService) };
  }

  /** `all` (403) → lock → cap (409) → insert (name taken: 409) → audit. */
  async create(actor: Actor, raw: unknown, c?: AuditContext): Promise<shared.BookingService> {
    const b = parsed(shared.serviceCreateSchema, raw);
    const row = await this.inTenant(actor, async (tx, p) => {
      access.requireAllScope(p, SETTINGS);
      await repo.lockTenantServices(tx);
      if ((await repo.countActive(tx)) >= shared.BOOKING_SERVICE_MAX)
        throw fail(409, C.SERVICE_LIMIT_REACHED);
      const made = await repo.insertService(tx, {
        name: b.name,
        category: b.category ?? null,
        description: b.description ?? null,
        durationMinutes: b.durationMinutes,
        cleanupMinutes: b.cleanupMinutes ?? 0,
        priceVnd: b.priceVnd ?? null,
        requiresDoctor: b.requiresDoctor ?? false,
        resourceKind: b.resourceKind ?? null,
        sortOrder: b.sortOrder ?? 0,
      });
      const codes = (Object.keys(b) as (keyof Fields)[]).map((k) => COLUMN[k]);
      await this.record(tx, actor, made.id, { action: 'created', fieldCodes: codes }, c);
      return made;
    }).catch(mapped);
    return toService(row);
  }

  /** `all` (403) → [restore: lock first] → 404 → stale (409) → [restore: cap 409] → update. */
  async update(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    const { version, ...b } = parsed(shared.serviceUpdateSchema, raw);
    const row = await this.inTenant(actor, async (tx, p) => {
      access.requireAllScope(p, SETTINGS);
      // A restore takes the cap lock BEFORE the row lock, as a create does (no lock cycle).
      if (b.status === 'active') await repo.lockTenantServices(tx);
      const cur = await repo.findService(tx, id, 'update');
      if (cur === undefined) throw scopedNotFound();
      if (cur.version !== version) throw fail(409, C.VERSION_CONFLICT);
      const was = fieldsOf(cur);
      const next: Fields = { ...was, ...b };
      const keys = changedKeys(was, next);
      if (keys.length === 0) return cur;
      const restoring = was.status === 'archived' && next.status === 'active';
      if (restoring && (await repo.countActive(tx)) >= shared.BOOKING_SERVICE_MAX)
        throw fail(409, C.SERVICE_LIMIT_REACHED);
      const updated = await repo.updateService(tx, cur.id, version, next);
      if (updated === undefined) throw fail(409, C.VERSION_CONFLICT);
      const action = restoring ? 'restored' : next.status !== was.status ? 'archived' : 'updated';
      await this.record(tx, actor, cur.id, { action, fieldCodes: keys.map((k) => COLUMN[k]) }, c);
      return updated;
    }).catch(mapped);
    return toService(row);
  }

  /** Any catalogue reader (403) → branch covered (404) → active services with the branch row. */
  async listAtBranch(actor: Actor, branchId: string): Promise<{ items: BranchServiceItem[] }> {
    const rows = await this.inTenant(actor, async (tx, p) => {
      access.requireAny(p, access.CATALOGUE_READERS);
      if (!(await access.branchCovered(tx, actor.userId, p, branchId, true)))
        throw scopedNotFound();
      return repo.listBranchServices(tx, branchId);
    });
    return {
      items: rows.map(({ enabled, overrideDuration, overrideCleanup, ...s }) => ({
        service: toService(s),
        enabled,
        durationMinutes: overrideDuration,
        cleanupMinutes: overrideCleanup,
        effectiveDurationMinutes: overrideDuration ?? s.durationMinutes,
        effectiveCleanupMinutes: overrideCleanup ?? s.cleanupMinutes,
      })),
    };
  }

  /** booking.settings over the branch (403/404) → service (404; archived + enable: 409) →
   * replace the row (no row and nothing set: unchanged) → audit only when something changed. */
  async putAtBranch(
    actor: Actor,
    branchId: string,
    serviceId: string,
    raw: unknown,
    c?: AuditContext,
  ): Promise<shared.BranchService> {
    const b = parsed(shared.branchServiceUpsertSchema, raw);
    const row = await this.inTenant(actor, async (tx, p) => {
      access.requireAny(p, [SETTINGS]);
      if (!(await access.branchCovered(tx, actor.userId, p, branchId, false)))
        throw scopedNotFound();
      // FOR SHARE: an archive cannot slip in between this check and the write.
      const svc = await repo.findService(tx, serviceId, 'share');
      if (svc === undefined) throw scopedNotFound();
      if (svc.status === 'archived' && b.enabled) throw fail(409, C.SERVICE_ARCHIVED);
      const next: repo.BranchServiceRow = {
        serviceId: svc.id,
        enabled: b.enabled,
        durationMinutes: b.durationMinutes ?? null,
        cleanupMinutes: b.cleanupMinutes ?? null,
      };
      const cur = (await repo.findBranchService(tx, branchId, svc.id)) ?? {
        serviceId: svc.id,
        enabled: false,
        durationMinutes: null,
        cleanupMinutes: null,
      };
      const keys = changedKeys(cur, next) as (keyof typeof BRANCH_COLUMN)[];
      if (keys.length === 0) return cur;
      const saved = await repo.upsertBranchService(tx, branchId, next);
      const fieldCodes = keys.map((k) => BRANCH_COLUMN[k]);
      await this.record(tx, actor, svc.id, { action: 'updated', fieldCodes, branchId }, c);
      return saved;
    });
    return shared.branchServiceSchema.parse(row);
  }

  private record(
    tx: Tx,
    actor: Actor,
    serviceId: string,
    after: { action: 'created' | 'updated' | 'archived' | 'restored'; fieldCodes: Column[] } & {
      branchId?: string;
    },
    c?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'service.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: serviceId,
      after,
      ...(c === undefined ? {} : { context: c }),
    });
  }
}
