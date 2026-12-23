// S32-04 P2; erd.md; permissions.md §7.12. Catalogue of prepaid vouchers (flow of the service
// packages). Order: gate (403), zod (400), lock, 404, version (409), archived (409), cap, write, audit.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext, VOUCHER_CHANGED_FIELDS } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { effectiveOf, requireAllScope } from '../booking-access.js';
import * as repo from './vouchers.repository.js';

export type Actor = { tenantId: string; userId: string };
type Column = (typeof VOUCHER_CHANGED_FIELDS)[number];
type VoucherAudit = {
  action: 'created' | 'updated' | 'archived' | 'restored';
  fieldCodes: Column[];
};
const C = shared.VOUCHER_ERROR_CODES;
const fail = (status: number, code: shared.VoucherErrorCode) => new AppException(status, code);
const SETTINGS = 'booking.settings';
const includeArchivedSchema = z.enum(['true', 'false']).optional();
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  return result.data;
}
/** DB errors to API errors: name taken, archived guard (409). */
const mapped = (e: unknown): never => {
  if (repo.isNameTaken(e)) throw fail(409, C.VOUCHER_NAME_TAKEN);
  if (repo.isGuard(e, 'voucher_archived')) throw fail(409, C.VOUCHER_ARCHIVED);
  throw e;
};
const CODES = [
  ['name', 'name'],
  ['faceValueVnd', 'face_value_vnd'],
  ['salePriceVnd', 'sale_price_vnd'],
  ['validDays', 'valid_days'],
  ['sortOrder', 'sort_order'],
  ['status', 'status'],
] as const satisfies readonly (readonly [keyof repo.VoucherFields | 'status', Column])[];

const dto = (row: repo.VoucherRow): shared.Voucher =>
  shared.voucherSchema.parse({
    ...row,
    warnings: shared.voucherWarnings(row.faceValueVnd, row.salePriceVnd),
  });

@Injectable()
export class VouchersService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      requireAllScope(await effectiveOf(tx, actor.userId), SETTINGS);
      return fn(tx);
    });
  }

  async list(actor: Actor, rawIncludeArchived: unknown): Promise<shared.VoucherList> {
    const rows = await this.run(actor, (tx) =>
      repo.listVouchers(tx, parsed(includeArchivedSchema, rawIncludeArchived) === 'true'),
    );
    return shared.voucherListSchema.parse({ items: rows.map(dto) });
  }

  /** S32-06: the active vouchers a seller picks from; the route gate is `customer.order`. */
  async listOptions(actor: Actor): Promise<shared.VoucherOptionList> {
    const rows = await withTenant(actor.tenantId, (tx) => repo.listVouchers(tx, false));
    return shared.voucherOptionListSchema.parse({
      items: rows.map(({ id, name, faceValueVnd, salePriceVnd, validDays }) => ({
        id,
        name: shared.maskPhonesInText(name),
        faceValueVnd,
        salePriceVnd,
        validDays,
      })),
    });
  }

  async create(actor: Actor, raw: unknown, c?: AuditContext): Promise<shared.Voucher> {
    const row = await this.run(actor, async (tx) => {
      const b = parsed(shared.voucherCreateSchema, raw);
      await repo.lockCatalog(tx);
      if ((await repo.countActive(tx)) >= shared.VOUCHER_MAX)
        throw fail(409, C.VOUCHER_LIMIT_REACHED);
      const id = await repo.insertVoucher(tx, b, actor.userId);
      const fieldCodes: Column[] = CODES.filter(
        ([key]) => key !== 'status' && b[key] !== undefined,
      ).map(([, code]) => code);
      await this.record(tx, actor, id, { action: 'created', fieldCodes }, c);
      return (await repo.findVoucher(tx, id))!;
    }).catch(mapped);
    return dto(row);
  }

  async update(actor: Actor, id: string, raw: unknown, c?: AuditContext): Promise<shared.Voucher> {
    const row = await this.run(actor, async (tx) => {
      const { version, ...b } = parsed(shared.voucherUpdateSchema, raw);
      // A restore takes the cap lock before the row lock, as a create does (no lock cycle).
      if (b.status === 'active') await repo.lockCatalog(tx);
      const cur = await repo.findVoucher(tx, id, 'update');
      if (cur === undefined) throw scopedNotFound();
      if (cur.version !== version) throw fail(409, C.VERSION_CONFLICT);
      if (cur.status === 'archived' && b.status !== 'active') throw fail(409, C.VOUCHER_ARCHIVED);
      const next = {
        name: b.name ?? cur.name,
        faceValueVnd: b.faceValueVnd ?? cur.faceValueVnd,
        salePriceVnd: b.salePriceVnd ?? cur.salePriceVnd,
        validDays: b.validDays === undefined ? cur.validDays : b.validDays,
        sortOrder: b.sortOrder ?? cur.sortOrder,
        status: b.status ?? cur.status,
      };
      const codes: Column[] = CODES.filter(([key]) => next[key] !== cur[key]).map(
        ([, code]) => code,
      );
      if (codes.length === 0) return cur;
      const restoring = cur.status === 'archived' && next.status === 'active';
      if (restoring && (await repo.countActive(tx)) >= shared.VOUCHER_MAX)
        throw fail(409, C.VOUCHER_LIMIT_REACHED);
      if (!(await repo.updateVoucher(tx, cur.id, version, next, actor.userId)))
        throw fail(409, C.VERSION_CONFLICT);
      const action = restoring ? 'restored' : next.status !== cur.status ? 'archived' : 'updated';
      await this.record(tx, actor, cur.id, { action, fieldCodes: codes }, c);
      return (await repo.findVoucher(tx, cur.id))!;
    }).catch(mapped);
    return dto(row);
  }

  private record(tx: Tx, actor: Actor, voucherId: string, after: VoucherAudit, c?: AuditContext) {
    return this.audit.record(tx, {
      action: 'billing.voucher_catalog_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: voucherId,
      after,
      ...(c === undefined ? {} : { context: c }),
    });
  }
}
