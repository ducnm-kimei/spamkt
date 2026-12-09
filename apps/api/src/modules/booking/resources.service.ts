// S4-05d; US-BKG-02; permissions.md §7.2 item 3; CLAUDE.md invariants 1, 2, 3, 8. One withTenant
// per call, permissions re-read in it; booking.settings over the branch (403 without the
// permission, 404 for a branch outside the scope). Each change is audited in the same
// transaction with ids and column codes only (never a name); an unchanged PATCH is not audited.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext, RESOURCE_CHANGED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './booking-access.js';
import * as repo from './resources.repository.js';

type Actor = { tenantId: string; userId: string };
type Column = (typeof RESOURCE_CHANGED_FIELDS)[number];
const C = shared.BOOKING_CONFIG_ERROR_CODES;
const fail = (status: number, code: shared.BookingConfigErrorCode) =>
  new AppException(status, code);
const COLUMNS: Column[] = ['name', 'kind', 'capacity', 'status'];
const includeArchivedSchema = z.enum(['true', 'false']).optional();

function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  return result.data;
}
const fieldsOf = (r: repo.ResourceRow): repo.ResourceFields => ({
  name: r.name,
  kind: r.kind,
  capacity: r.capacity,
  status: r.status,
});
const mapped = (e: unknown) => {
  if (repo.isNameTaken(e)) throw fail(409, C.RESOURCE_NAME_TAKEN);
  throw e;
};
const toResource = (row: repo.ResourceRow) => shared.resourceSchema.parse(row);

@Injectable()
export class ResourcesService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  /** booking.settings (403) → branch covered (404) → body of fn. */
  private inBranch<T>(actor: Actor, branchId: string, fn: (tx: Tx) => Promise<T>) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await access.effectiveOf(tx, actor.userId);
      access.requireAny(p, ['booking.settings']);
      if (!(await access.branchCovered(tx, actor.userId, p, branchId, false)))
        throw scopedNotFound();
      return fn(tx);
    });
  }

  async list(actor: Actor, branchId: string, rawIncludeArchived: unknown) {
    const includeArchived = parsed(includeArchivedSchema, rawIncludeArchived) === 'true';
    const rows = await this.inBranch(actor, branchId, (tx) =>
      repo.listResources(tx, branchId, includeArchived),
    );
    return { items: rows.map(toResource) };
  }

  /** lock → cap (409) → insert (name taken: 409) → audit. */
  async create(actor: Actor, branchId: string, raw: unknown, c?: AuditContext) {
    const b = parsed(shared.resourceCreateSchema, raw);
    const row = await this.inBranch(actor, branchId, async (tx) => {
      await repo.lockBranchResources(tx, branchId);
      if ((await repo.countActive(tx, branchId)) >= shared.BOOKING_RESOURCE_MAX_PER_BRANCH)
        throw fail(409, C.RESOURCE_LIMIT_REACHED);
      const made = await repo.insertResource(tx, branchId, {
        name: b.name,
        kind: b.kind,
        capacity: b.capacity ?? 1,
        status: 'active',
      });
      await this.record(tx, actor, made, ['name', 'kind', 'capacity'], c);
      return made;
    }).catch(mapped);
    return toResource(row);
  }

  /** S16-09a: set the active count per kind. lock → cap (409) → create/archive → audit. */
  async setCounts(actor: Actor, branchId: string, raw: unknown, c?: AuditContext) {
    const { counts } = parsed(shared.resourceBulkSchema, raw);
    const rows = await this.inBranch(actor, branchId, async (tx) => {
      await repo.lockBranchResources(tx, branchId);
      // Lock every candidate in lockFrame's order before reading counts or archiving newest first.
      await repo.lockActiveBranchResources(tx, branchId);
      const active = await repo.listResources(tx, branchId, false);
      const wanted = shared.BOOKING_RESOURCE_KIND_CODES.flatMap((kind) => {
        const want = counts[kind];
        return want === undefined ? [] : [{ kind, want }];
      });
      const total = wanted.reduce(
        (sum, { kind, want }) => sum - active.filter((r) => r.kind === kind).length + want,
        active.length,
      );
      if (total > shared.BOOKING_RESOURCE_MAX_PER_BRANCH) throw fail(409, C.RESOURCE_LIMIT_REACHED);
      const taken = new Set(active.map((r) => r.name.toLowerCase()));
      let changed = false;
      for (const { kind, want } of wanted) {
        const mine = active.filter((r) => r.kind === kind);
        for (let i = mine.length; i < want; i += 1) {
          const prefix = shared.BOOKING_RESOURCE_DEFAULT_NAMES[kind];
          let n = 1;
          while (taken.has(`${prefix} ${n}`.toLowerCase())) n += 1;
          const name = `${prefix} ${n}`;
          taken.add(name.toLowerCase());
          const made = await repo.insertResource(tx, branchId, {
            name,
            kind,
            capacity: 1,
            status: 'active',
          });
          await this.record(tx, actor, made, ['name', 'kind', 'capacity'], c);
          changed = true;
        }
        let excess = mine.length - want;
        // Newest first (uuid v7); a resource in use is kept.
        for (const r of [...mine].sort((a, b) => (a.id < b.id ? 1 : -1))) {
          if (excess <= 0) break;
          const cur = await repo.findResource(tx, branchId, r.id);
          if (cur === undefined || cur.status !== 'active' || cur.kind !== kind) continue;
          if ((await repo.countInUse(tx, cur.id)) > 0) continue;
          const updated = await repo.updateResource(tx, cur.id, cur.version, {
            ...fieldsOf(cur),
            status: 'archived',
          });
          if (updated === undefined) throw fail(409, C.VERSION_CONFLICT);
          await this.record(tx, actor, updated, ['status'], c);
          excess -= 1;
          changed = true;
        }
        if (excess > 0) throw fail(409, C.RESOURCE_IN_USE);
      }
      return changed ? repo.listResources(tx, branchId, false) : active;
    }).catch(mapped);
    return { items: rows.map(toResource) };
  }

  /** → row lock (404) → stale (409) → in use (409) → update. */
  async update(actor: Actor, branchId: string, id: string, raw: unknown, c?: AuditContext) {
    const { version, ...b } = parsed(shared.resourceUpdateSchema, raw);
    const row = await this.inBranch(actor, branchId, async (tx) => {
      // Cap lock BEFORE the row lock, as a create takes it (no lock cycle).
      if (b.status === 'active') await repo.lockBranchResources(tx, branchId);
      const cur = await repo.findResource(tx, branchId, id);
      if (cur === undefined) throw scopedNotFound();
      if (cur.version !== version) throw fail(409, C.VERSION_CONFLICT);
      const was = fieldsOf(cur);
      const next = { ...was, ...b };
      const changed = COLUMNS.filter((k) => was[k] !== next[k]);
      if (changed.length === 0) return cur;
      const archiving = was.status === 'active' && next.status === 'archived';
      if ((archiving || was.kind !== next.kind) && (await repo.countInUse(tx, cur.id)) > 0)
        throw fail(409, C.RESOURCE_IN_USE);
      if (
        was.status === 'archived' &&
        next.status === 'active' &&
        (await repo.countActive(tx, branchId)) >= shared.BOOKING_RESOURCE_MAX_PER_BRANCH
      )
        throw fail(409, C.RESOURCE_LIMIT_REACHED);
      const updated = await repo.updateResource(tx, cur.id, version, next);
      if (updated === undefined) throw fail(409, C.VERSION_CONFLICT);
      await this.record(tx, actor, updated, changed, c);
      return updated;
    }).catch(mapped);
    return toResource(row);
  }

  private record(
    tx: Tx,
    actor: Actor,
    r: repo.ResourceRow,
    fieldCodes: Column[],
    c?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'resource.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: r.id,
      after: { branchId: r.branchId, fieldCodes },
      ...(c === undefined ? {} : { context: c }),
    });
  }
}
