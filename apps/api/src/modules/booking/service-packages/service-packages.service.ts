// S13-08b; erd.md §18; permissions.md §7.12. Catalogue + image (flow of portal-assets.service.ts).
// Order: gate (403), zod (400), lock, 404, version (409), archived (409), cap, write, audit.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { BrandingKeyError, BrandingStorage } from '../../../platform/storage/branding-storage.js';
import type { AuditContext, SERVICE_PACKAGE_CHANGED_FIELDS } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { checkPortalImage } from '../../portal/portal-image.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { effectiveOf, requireAllScope } from '../booking-access.js';
import * as repo from './service-packages.repository.js';

export type Actor = { tenantId: string; userId: string };
type Column = (typeof SERVICE_PACKAGE_CHANGED_FIELDS)[number];
type PackageAudit = {
  action: 'created' | 'updated' | 'archived' | 'restored' | 'image_changed';
  fieldCodes: Column[];
};
const C = shared.SERVICE_PACKAGE_ERROR_CODES;
const fail = (status: number, code: shared.ServicePackageErrorCode) =>
  new AppException(status, code);
const SETTINGS = 'booking.settings';
const includeArchivedSchema = z.enum(['true', 'false']).optional();
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  return result.data;
}
/** DB errors to API errors: name taken, archived (409), inactive service (422), line shape (400). */
const mapped = (e: unknown): never => {
  if (repo.isNameTaken(e)) throw fail(409, C.SERVICE_PACKAGE_NAME_TAKEN);
  if (repo.isGuard(e, 'service_package_archived')) throw fail(409, C.SERVICE_PACKAGE_ARCHIVED);
  if (repo.isGuard(e, 'service_package_item_service_inactive'))
    throw fail(422, C.SERVICE_PACKAGE_SERVICE_INVALID);
  if (
    repo.isGuard(e, 'service_package_items_cap') ||
    repo.isGuard(e, 'service_package_items_sessions_kind')
  )
    throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  throw e;
};
const CODES = [
  ['name', 'name'],
  ['description', 'description'],
  ['referencePriceVnd', 'reference_price_vnd'],
  ['sortOrder', 'sort_order'],
  ['status', 'status'],
  ['validDays', 'valid_days'],
] as const satisfies readonly (readonly [keyof repo.PackageFields | 'status', Column])[];
const itemsKey = (items: readonly repo.ItemInput[]) =>
  items
    .map((i) => `${i.serviceId}:${i.sessionsIncluded}`)
    .sort()
    .join(',');
@Injectable()
export class ServicePackagesService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(BrandingStorage) private readonly storage: BrandingStorage,
  ) {}

  private run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      requireAllScope(await effectiveOf(tx, actor.userId), SETTINGS);
      return fn(tx);
    });
  }

  private async dto(actor: Actor, row: repo.PackageRow): Promise<shared.ServicePackage> {
    const { imageKey, ...rest } = row;
    const imageUrl =
      imageKey !== null && this.storage.available
        ? await this.storage.createPortalReadUrl(actor.tenantId, imageKey).catch(() => null)
        : null;
    return shared.servicePackageSchema.parse({ ...rest, hasImage: imageKey !== null, imageUrl });
  }

  async list(actor: Actor, rawIncludeArchived: unknown) {
    const rows = await this.run(actor, (tx) =>
      repo.listPackages(tx, parsed(includeArchivedSchema, rawIncludeArchived) === 'true'),
    );
    return { items: await Promise.all(rows.map((row) => this.dto(actor, row))) };
  }

  async create(actor: Actor, raw: unknown, c?: AuditContext) {
    const row = await this.run(actor, async (tx) => {
      const b = parsed(shared.servicePackageCreateSchema, raw);
      await repo.lockCatalog(tx);
      if ((await repo.countActive(tx)) >= shared.SERVICE_PACKAGE_MAX)
        throw fail(409, C.SERVICE_PACKAGE_LIMIT_REACHED);
      await this.requireActiveServices(tx, b.items);
      const id = await repo.insertPackage(tx, b, actor.userId);
      await repo.replaceItems(tx, id, b.items);
      const given = CODES.filter(([key]) => key !== 'status' && b[key] !== undefined);
      const fieldCodes: Column[] = [...given.map(([, code]) => code), 'items'];
      await this.record(tx, actor, id, { action: 'created', fieldCodes }, c);
      return (await repo.findPackage(tx, id))!;
    }).catch(mapped);
    return this.dto(actor, row);
  }

  async update(actor: Actor, id: string, raw: unknown, c?: AuditContext) {
    const row = await this.run(actor, async (tx) => {
      const { version, ...b } = parsed(shared.servicePackageUpdateSchema, raw);
      // A restore takes the cap lock before the row lock, as a create does (no lock cycle).
      if (b.status === 'active') await repo.lockCatalog(tx);
      const cur = await repo.findPackage(tx, id, 'update');
      if (cur === undefined) throw scopedNotFound();
      if (cur.version !== version) throw fail(409, C.VERSION_CONFLICT);
      if (cur.status === 'archived' && b.status !== 'active')
        throw fail(409, C.SERVICE_PACKAGE_ARCHIVED);
      const next = {
        name: b.name ?? cur.name,
        description: b.description === undefined ? cur.description : b.description,
        referencePriceVnd:
          b.referencePriceVnd === undefined ? cur.referencePriceVnd : b.referencePriceVnd,
        sortOrder: b.sortOrder ?? cur.sortOrder,
        status: b.status ?? cur.status,
        validDays: b.validDays === undefined ? cur.validDays : b.validDays,
      };
      // The kind is fixed: validity and new lines must fit the stored one.
      const unlimited = cur.kind === 'time';
      if (
        (unlimited && next.validDays === null) ||
        b.items?.some((i) => (i.sessionsIncluded === null) !== unlimited)
      )
        throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const codes: Column[] = CODES.filter(([key]) => next[key] !== cur[key]).map(([, c]) => c);
      const itemsChanged = b.items !== undefined && itemsKey(b.items) !== itemsKey(cur.items);
      if (itemsChanged) codes.push('items');
      if (codes.length === 0) return cur;
      const restoring = cur.status === 'archived' && next.status === 'active';
      if (restoring && (await repo.countActive(tx)) >= shared.SERVICE_PACKAGE_MAX)
        throw fail(409, C.SERVICE_PACKAGE_LIMIT_REACHED);
      if (itemsChanged) await this.requireActiveServices(tx, b.items!);
      if (!(await repo.updatePackage(tx, cur.id, version, next, actor.userId)))
        throw fail(409, C.VERSION_CONFLICT);
      if (itemsChanged) await repo.replaceItems(tx, cur.id, b.items!);
      const action = restoring ? 'restored' : next.status !== cur.status ? 'archived' : 'updated';
      await this.record(tx, actor, cur.id, { action, fieldCodes: codes }, c);
      return (await repo.findPackage(tx, cur.id))!;
    }).catch(mapped);
    return this.dto(actor, row);
  }

  private gated<T extends z.ZodType>(actor: Actor, schema: T, raw: unknown) {
    return this.run(actor, async () => parsed(schema, raw));
  }

  async createImageUpload(actor: Actor, raw: unknown) {
    const body = await this.gated(actor, shared.servicePackageImageUploadRequestSchema, raw);
    return this.storage.createPortalUpload(actor.tenantId, 'package', body.contentType);
  }

  async associateImage(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    const body = await this.gated(actor, shared.servicePackageImageAssociateSchema, raw);
    // Early 404/archived checks before the storage work; repeated under lock in setImage().
    const cur = await this.run(actor, (tx) => repo.findPackage(tx, id));
    if (cur === undefined) throw scopedNotFound();
    if (cur.status !== 'active') throw fail(409, C.SERVICE_PACKAGE_ARCHIVED);
    try {
      this.storage.assertPortalUploadKey(actor.tenantId, body.uploadKey);
    } catch (e) {
      if (e instanceof BrandingKeyError) throw fail(400, C.SERVICE_PACKAGE_IMAGE_INVALID);
      throw e;
    }
    const bytes = await this.storage.readPortalUpload(
      actor.tenantId,
      body.uploadKey,
      shared.SERVICE_PACKAGE_IMAGE_MAX_BYTES,
    );
    if (bytes === undefined) throw fail(409, C.SERVICE_PACKAGE_IMAGE_NOT_UPLOADED);
    const checked = bytes === 'too_large' ? null : await checkPortalImage('package', bytes);
    if (!checked) {
      await this.discard(actor, body.uploadKey);
      throw fail(422, C.SERVICE_PACKAGE_IMAGE_INVALID);
    }
    const key = await this.storage.putPortalAsset(actor.tenantId, checked.bytes, checked.type);
    const saved = await this.setImage(actor, id, key, body.version, context).catch(
      async (e: unknown) => {
        await this.discard(actor, key);
        throw e;
      },
    );
    await this.discard(actor, body.uploadKey);
    return this.finishImage(actor, saved);
  }

  async removeImage(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    const body = await this.gated(actor, shared.servicePackageImageRemoveSchema, raw);
    return this.finishImage(actor, await this.setImage(actor, id, null, body.version, context));
  }

  private async finishImage(actor: Actor, done: { previous: string | null; row: repo.PackageRow }) {
    if (done.previous) await this.discard(actor, done.previous);
    return this.dto(actor, done.row);
  }

  private async discard(actor: Actor, key: string) {
    await this.storage.deletePortalObject(actor.tenantId, key).catch(() => undefined);
  }

  /** Row lock, 404, version (409), archived (409), key, audit: the old key and the new row. */
  private setImage(actor: Actor, id: string, key: string | null, v: number, c?: AuditContext) {
    return this.run(actor, async (tx) => {
      const cur = await repo.findPackage(tx, id, 'update');
      if (cur === undefined) throw scopedNotFound();
      if (cur.version !== v) throw fail(409, C.VERSION_CONFLICT);
      if (cur.status !== 'active') throw fail(409, C.SERVICE_PACKAGE_ARCHIVED);
      if (cur.imageKey === key) return { previous: null, row: cur };
      if (!(await repo.setImageKey(tx, cur.id, v, key, actor.userId)))
        throw fail(409, C.VERSION_CONFLICT);
      const audit: PackageAudit = { action: 'image_changed', fieldCodes: ['image_key'] };
      await this.record(tx, actor, cur.id, audit, c);
      return { previous: cur.imageKey, row: (await repo.findPackage(tx, cur.id))! };
    }).catch(mapped);
  }

  /** 422 unless every service is an active service of this tenant. */
  private async requireActiveServices(tx: Tx, items: readonly repo.ItemInput[]) {
    const active = await repo.activeServiceIds(
      tx,
      items.map((i) => i.serviceId),
    );
    if (items.some((i) => !active.has(i.serviceId)))
      throw fail(422, C.SERVICE_PACKAGE_SERVICE_INVALID);
  }

  private record(tx: Tx, actor: Actor, packageId: string, after: PackageAudit, c?: AuditContext) {
    return this.audit.record(tx, {
      action: 'booking.package_catalog_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: packageId,
      after,
      ...(c === undefined ? {} : { context: c }),
    });
  }
}
