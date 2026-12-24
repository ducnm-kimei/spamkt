// S8-07a: permission -> plan -> parse -> row -> state. Audit and units share the write transaction.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext, PRODUCT_CHANGED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PortalImageFlow } from '../portal/portal-image-flow.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as repo from './products.repository.js';

type Actor = access.Actor;
type Column = (typeof PRODUCT_CHANGED_FIELDS)[number];
const C = shared.INVENTORY_ERROR_CODES;
const conflict = () => new AppException(409, C.VERSION_CONFLICT);
const COLUMN = {
  code: 'code',
  name: 'name',
  category: 'category',
  kind: 'kind',
  baseUnit: 'base_unit',
  salePriceVnd: 'sale_price_vnd',
  units: 'units',
} as const;
const listSchema = z.object({
  status: z.enum(['active', 'archived', 'all']).default('active'),
  kind: z.enum(shared.PRODUCT_KIND_CODES).optional(),
  q: z.string().optional(),
});
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  if (r.error.issues.some((i) => i.message === 'unit name duplicate'))
    throw new AppException(422, C.UNIT_NAME_DUPLICATE);
  throw access.badRequest();
}
const mapped = (e: unknown): never => {
  if (access.hasPgError(e, '23505', (x) => x.constraint === 'products_tenant_code_key'))
    throw new AppException(409, C.PRODUCT_CODE_TAKEN);
  if (access.hasPgError(e, '23514', (x) => x.constraint === 'products_sale_price_retail_only'))
    throw new AppException(422, C.SALE_PRICE_CONSUMABLE);
  throw e;
};
// Compare the set by exact name and numeric factor; request order and decimal padding do not change it.
const unitSet = (units: { name: string; factor: string }[]) =>
  JSON.stringify(
    units
      .map((u) => {
        const [whole, fraction = ''] = u.factor.split('.');
        return [u.name, BigInt(whole! + fraction.padEnd(shared.FACTOR_SCALE, '0')).toString()];
      })
      .sort(([a = ''], [b = '']) => (a < b ? -1 : a > b ? 1 : 0)),
  );

@Injectable()
export class ProductsService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PortalImageFlow) private readonly flow: PortalImageFlow,
  ) {}
  /** Response DTO: a signed image URL instead of the key; the sale price only for managers. */
  private async toDto(actor: Actor, row: repo.ProductRow, p: shared.EffectivePermissions) {
    const { imageKey, ...rest } = row;
    const dto: shared.Product = {
      ...rest,
      hasImage: imageKey !== null,
      imageUrl: await this.flow.readUrl(actor.tenantId, imageKey),
    };
    if (shared.scopeOf(p, 'inventory.manage') === undefined) delete dto.salePriceVnd;
    return shared.productSchema.parse(dto);
  }
  private run<T>(
    actor: Actor,
    write: boolean,
    fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>,
  ) {
    return access.inventoryTx(actor, async (tx, p) => {
      if (write) access.requireManageAll(p);
      else access.requireReader(p);
      await requireInventoryEnabled(tx);
      return fn(tx, p);
    });
  }
  list(actor: Actor, raw: unknown) {
    return this.run(actor, false, async (tx, p) => {
      const query = parsed(listSchema, raw);
      const paging = access.parsePage(raw as Record<string, unknown>);
      const page = access.pageOf(
        await repo.listProducts(tx, { ...query, ...paging }),
        paging.limit,
      );
      return shared.productPageSchema.parse({
        ...page,
        items: await Promise.all(page.items.map((row) => this.toDto(actor, row, p))),
      });
    });
  }
  get(actor: Actor, id: string) {
    return this.run(actor, false, async (tx, p) => {
      const row = await repo.findProduct(tx, id);
      if (!row) throw scopedNotFound();
      return this.toDto(actor, row, p);
    });
  }
  create(actor: Actor, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx, p) => {
      const b = parsed(shared.productCreateSchema, raw);
      if (b.kind === 'consumable' && b.salePriceVnd != null)
        throw new AppException(422, C.SALE_PRICE_CONSUMABLE);
      const row = await repo.insertProduct(tx, actor.userId, {
        ...b,
        category: b.category ?? null,
        salePriceVnd: b.salePriceVnd ?? null,
      });
      const fields = (Object.keys(COLUMN) as (keyof typeof COLUMN)[])
        .filter(
          (key) =>
            Object.hasOwn(raw as object, key) && (key !== 'salePriceVnd' || b.salePriceVnd != null),
        )
        .map((key) => COLUMN[key]);
      await this.record(tx, actor, row.id, 'create', fields, context);
      if (row.salePriceVnd != null)
        await this.recordPrice(tx, actor, row.id, null, row.salePriceVnd, context);
      return this.toDto(actor, row, p);
    }).catch(mapped);
  }
  update(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx, p) => {
      const { expectedVersion, ...b } = parsed(shared.productUpdateSchema, raw);
      const cur = await repo.findProduct(tx, id, true);
      if (!cur) throw scopedNotFound();
      if (cur.version !== expectedVersion) throw conflict();
      const next = {
        name: b.name ?? cur.name,
        category: b.category === undefined ? cur.category : b.category,
        baseUnit: b.baseUnit ?? cur.baseUnit,
        salePriceVnd: b.salePriceVnd === undefined ? (cur.salePriceVnd ?? null) : b.salePriceVnd,
      };
      if (cur.kind === 'consumable' && next.salePriceVnd !== null)
        throw new AppException(422, C.SALE_PRICE_CONSUMABLE);
      const units = b.units ?? cur.units;
      const names = [next.baseUnit, ...units.map((u) => u.name)].map((n) => n.toLowerCase());
      if (new Set(names).size !== names.length) throw new AppException(422, C.UNIT_NAME_DUPLICATE);
      const fields: Column[] = (['name', 'category', 'baseUnit'] as const)
        .filter((key) => cur[key] !== next[key])
        .map((key) => COLUMN[key]);
      const unitsChanged = unitSet(cur.units) !== unitSet(units);
      if (unitsChanged) fields.push('units');
      const priceChanged = next.salePriceVnd !== (cur.salePriceVnd ?? null);
      if (priceChanged) fields.push('sale_price_vnd');
      if (!fields.length) return this.toDto(actor, cur, p);
      if (!(await repo.updateProduct(tx, cur.id, expectedVersion, next))) throw conflict();
      if (unitsChanged) await repo.replaceUnits(tx, cur.id, units);
      await this.record(tx, actor, cur.id, 'update', fields, context);
      if (priceChanged)
        await this.recordPrice(
          tx,
          actor,
          cur.id,
          cur.salePriceVnd ?? null,
          next.salePriceVnd,
          context,
        );
      return this.toDto(actor, (await repo.findProduct(tx, cur.id))!, p);
    }).catch(mapped);
  }
  setArchived(actor: Actor, id: string, archived: boolean, context?: AuditContext) {
    return this.run(actor, true, async (tx, p) => {
      const cur = await repo.findProduct(tx, id, true);
      if (!cur) throw scopedNotFound();
      const status = archived ? 'archived' : 'active';
      if (cur.status === status) return this.toDto(actor, cur, p);
      if (!(await repo.updateProduct(tx, cur.id, cur.version, { status }))) throw conflict();
      await this.record(tx, actor, cur.id, archived ? 'archive' : 'restore', ['status'], context);
      return this.toDto(actor, (await repo.findProduct(tx, cur.id))!, p);
    }).catch(mapped);
  }
  async createImageUpload(actor: Actor, raw: unknown) {
    const body = await this.run(actor, true, async () =>
      parsed(shared.catalogImageUploadRequestSchema, raw),
    );
    return this.flow.createUpload(actor.tenantId, 'product', body.contentType);
  }
  async associateImage(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    const body = await this.run(actor, true, async (tx) => {
      const b = parsed(shared.productImageAssociateSchema, raw);
      // Early 404 / 409 before the storage work; repeated under the row lock in setImage().
      const cur = await repo.findProduct(tx, id);
      if (!cur) throw scopedNotFound();
      this.requireEditable(cur, b.expectedVersion);
      return b;
    });
    const checked = await this.flow.readChecked(actor.tenantId, 'product', body.uploadKey, {
      invalid: C.PRODUCT_IMAGE_INVALID,
      notUploaded: C.PRODUCT_IMAGE_NOT_UPLOADED,
    });
    const key = await this.flow.put(actor.tenantId, checked);
    const done = await this.setImage(actor, id, key, body.expectedVersion, context).catch(
      async (e: unknown) => {
        await this.flow.discard(actor.tenantId, key);
        throw e;
      },
    );
    await this.flow.discard(actor.tenantId, body.uploadKey);
    return this.finishImage(actor, done);
  }
  async removeImage(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    const body = await this.run(actor, true, async () =>
      parsed(shared.productImageRemoveSchema, raw),
    );
    return this.finishImage(
      actor,
      await this.setImage(actor, id, null, body.expectedVersion, context),
    );
  }
  private async finishImage(
    actor: Actor,
    done: { previous: string | null; row: repo.ProductRow; p: shared.EffectivePermissions },
  ) {
    if (done.previous) await this.flow.discard(actor.tenantId, done.previous);
    return this.toDto(actor, done.row, done.p);
  }
  /** Version (409) first, then archived (409). */
  private requireEditable(cur: repo.ProductRow, expectedVersion: number) {
    if (cur.version !== expectedVersion) throw conflict();
    if (cur.status !== 'active') throw new AppException(409, C.PRODUCT_ARCHIVED);
  }
  /** Row lock, 404, 409s, key swap and one audit row; returns the key to delete afterwards. */
  private setImage(
    actor: Actor,
    id: string,
    key: string | null,
    expectedVersion: number,
    context?: AuditContext,
  ) {
    return this.run(actor, true, async (tx, p) => {
      const cur = await repo.findProduct(tx, id, true);
      if (!cur) throw scopedNotFound();
      this.requireEditable(cur, expectedVersion);
      if (cur.imageKey === key) return { previous: null, row: cur, p };
      if (!(await repo.setImageKey(tx, cur.id, expectedVersion, key))) throw conflict();
      await this.record(tx, actor, cur.id, 'update', ['image_key'], context);
      return { previous: cur.imageKey, row: (await repo.findProduct(tx, cur.id))!, p };
    }).catch(mapped);
  }
  private record(
    tx: Tx,
    actor: Actor,
    objectId: string,
    action: 'create' | 'update' | 'archive' | 'restore',
    fields: Column[],
    context?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'inventory.product_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId,
      after: { action, fields },
      ...(context === undefined ? {} : { context }),
    });
  }
  private recordPrice(
    tx: Tx,
    actor: Actor,
    objectId: string,
    fromVnd: number | null,
    toVnd: number | null,
    context?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'inventory.product_price_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId,
      after: { fromVnd, toVnd },
      ...(context === undefined ? {} : { context }),
    });
  }
}
