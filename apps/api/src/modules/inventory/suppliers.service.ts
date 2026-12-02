// S8-07b: permission -> plan -> parse -> lookup -> state; audit contains column codes only.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext, SUPPLIER_CHANGED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as repo from './suppliers.repository.js';

type Column = (typeof SUPPLIER_CHANGED_FIELDS)[number];
const conflict = () => new AppException(409, shared.INVENTORY_ERROR_CODES.VERSION_CONFLICT);
const COLUMN = {
  name: 'name',
  contactName: 'contact_name',
  phoneE164: 'phone_e164',
  email: 'email',
  note: 'note',
} as const;
const listSchema = z.object({
  status: z.enum(['active', 'archived', 'all']).default('active'),
  q: z.string().optional(),
});
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const r = schema.safeParse(raw);
  if (!r.success) throw access.badRequest();
  return r.data;
}
@Injectable()
export class SuppliersService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  private run<T>(actor: access.Actor, write: boolean, fn: (tx: Tx) => Promise<T>) {
    return access.inventoryTx(actor, async (tx, p) => {
      if (write) access.requireManageAll(p);
      else access.requireReader(p);
      await requireInventoryEnabled(tx);
      return fn(tx);
    });
  }
  list(actor: access.Actor, raw: unknown) {
    return this.run(actor, false, async (tx) => {
      const query = parsed(listSchema, raw);
      const paging = access.parsePage(raw as Record<string, unknown>);
      return shared.supplierPageSchema.parse(
        access.pageOf(await repo.listSuppliers(tx, { ...query, ...paging }), paging.limit),
      );
    });
  }
  get(actor: access.Actor, id: string) {
    return this.run(actor, false, async (tx) => {
      const row = await repo.findSupplier(tx, id);
      if (!row) throw scopedNotFound();
      return shared.supplierSchema.parse(row);
    });
  }
  create(actor: access.Actor, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx) => {
      const b = parsed(shared.supplierCreateSchema, raw);
      const row = await repo.insertSupplier(tx, {
        ...b,
        contactName: b.contactName ?? null,
        phoneE164: b.phoneE164 ?? null,
        email: b.email ?? null,
        note: b.note ?? null,
      });
      const fields = (Object.keys(COLUMN) as (keyof typeof COLUMN)[])
        .filter((key) => Object.hasOwn(raw as object, key))
        .map((key) => COLUMN[key]);
      await this.record(tx, actor, row.id, 'create', fields, context);
      return shared.supplierSchema.parse(row);
    });
  }
  update(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx) => {
      const { expectedVersion, ...b } = parsed(shared.supplierUpdateSchema, raw);
      // The supplier name is required by both the table and response contract; only contacts can be cleared.
      if (b.name === null) throw access.badRequest();
      const cur = await repo.findSupplier(tx, id, true);
      if (!cur) throw scopedNotFound();
      if (cur.version !== expectedVersion) throw conflict();
      const next: repo.Editable = {
        name: b.name ?? cur.name,
        contactName: b.contactName === undefined ? cur.contactName : b.contactName,
        phoneE164: b.phoneE164 === undefined ? cur.phoneE164 : b.phoneE164,
        email: b.email === undefined ? cur.email : b.email,
        note: b.note === undefined ? cur.note : b.note,
      };
      const fields: Column[] = (Object.keys(COLUMN) as (keyof typeof COLUMN)[])
        .filter((key) => cur[key] !== next[key])
        .map((key) => COLUMN[key]);
      if (!fields.length) return shared.supplierSchema.parse(cur);
      if (!(await repo.updateSupplier(tx, cur.id, expectedVersion, next))) throw conflict();
      await this.record(tx, actor, cur.id, 'update', fields, context);
      return shared.supplierSchema.parse(await repo.findSupplier(tx, cur.id));
    });
  }
  setArchived(actor: access.Actor, id: string, archived: boolean, context?: AuditContext) {
    return this.run(actor, true, async (tx) => {
      const cur = await repo.findSupplier(tx, id, true);
      if (!cur) throw scopedNotFound();
      const status = archived ? 'archived' : 'active';
      if (cur.status === status) return shared.supplierSchema.parse(cur);
      if (!(await repo.updateSupplier(tx, cur.id, cur.version, { status }))) throw conflict();
      await this.record(tx, actor, cur.id, archived ? 'archive' : 'restore', ['status'], context);
      return shared.supplierSchema.parse(await repo.findSupplier(tx, cur.id));
    });
  }
  private record(
    tx: Tx,
    actor: access.Actor,
    objectId: string,
    action: 'create' | 'update' | 'archive' | 'restore',
    fields: Column[],
    context?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'inventory.supplier_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId,
      after: { action, fields },
      ...(context === undefined ? {} : { context }),
    });
  }
}
