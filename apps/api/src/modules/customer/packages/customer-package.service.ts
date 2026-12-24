// S13-01b: create/read/edit/cancel customer packages. One withTenant per call; permission (403),
// plan (403) and body validation (400) come in that order, before any lookup; scoped repository
// refusals map to 400/409/422; audit in the same transaction with ids, counts and field names only
// (never a title, note or reason). Texts are stored raw and masked in every answer. Nothing logged.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { requirePortalPlan } from '../../portal/portal-gate.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
} from '../billing/customer-billing.repository.js';
import { decodeBillingCursor } from '../billing/customer-billing-read.repository.js';
import { customerAccessOf } from '../customer-scope.js';
import { permissionsOf } from '../customer.service.js';
import { armPackageReconcile } from './customer-package-auto-use.js';
import {
  cancelPackage,
  insertPackage,
  listPackages,
  listTemplates,
  listUsages,
  type ManualUsageResult,
  type PackageRefusal,
  readPackage,
  reverseManual,
  updatePackage,
  useManual,
} from './customer-package.repository.js';

type Actor = { tenantId: string; userId: string };
const CODES = shared.CUSTOMER_PACKAGE_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });

function refusal(code: PackageRefusal): AppException {
  switch (code) {
    case 'EXPIRES_ON_PAST':
    case 'INVALID_INPUT':
      return badRequest();
    case 'BRANCH_UNAVAILABLE':
      return new AppException(422, CODES.BRANCH_UNAVAILABLE);
    case 'PACKAGE_SERVICE_UNAVAILABLE':
      return new AppException(422, CODES.PACKAGE_SERVICE_UNAVAILABLE);
    case 'PACKAGE_NOT_ACTIVE':
      return new AppException(409, CODES.PACKAGE_NOT_ACTIVE);
    case 'VERSION_CONFLICT':
      return new AppException(409, CODES.VERSION_CONFLICT);
    case 'PACKAGE_IN_USE':
      return new AppException(409, CODES.PACKAGE_IN_USE);
    case 'PACKAGE_PRICED':
      return new AppException(409, CODES.PACKAGE_PRICED);
  }
}

/** Refusals of a manual use or reversal: a missing package, line or usage is the scoped 404. */
function manualRefusal(code: Extract<ManualUsageResult, { ok: false }>['code']): AppException {
  switch (code) {
    case 'PACKAGE_NOT_FOUND':
    case 'ITEM_NOT_FOUND':
    case 'USAGE_NOT_FOUND':
      return scopedNotFound();
    default:
      return new AppException(409, CODES[code]);
  }
}

/** A line price is only taken by a package sale. */
function unpriced(body: shared.CreateCustomerPackageBody): shared.CreateCustomerPackageBody {
  if (body.items?.some((item) => item.priceVnd !== undefined)) throw badRequest();
  return body;
}

/** S31-01: a custom package: every line priced, the reference price is the sum minus discount. */
function priced(
  body: shared.CreateCustomerPackageBody,
  discountVnd: number,
): shared.CreateCustomerPackageBody {
  const prices = (body.items ?? []).flatMap((item) => item.priceVnd ?? []);
  if (
    body.catalogPackageId !== undefined ||
    body.referencePriceVnd !== undefined ||
    prices.length !== body.items?.length
  )
    throw badRequest();
  const money = shared.priceCustomPackage(prices, discountVnd);
  if (money === null) throw badRequest();
  return { ...body, referencePriceVnd: money.totalVnd };
}

const masked = (text: string | null) => (text === null ? null : shared.maskPhonesInText(text));

/** The package as every route answers it: phones masked in its texts. */
export function present(pkg: shared.CustomerPackage): shared.CustomerPackage {
  return shared.customerPackageSchema.parse({
    ...pkg,
    title: shared.maskPhonesInText(pkg.title),
    internalNote: masked(pkg.internalNote),
    cancelReason: masked(pkg.cancelReason),
  });
}

@Injectable()
export class CustomerPackageService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private async writeAccess(tx: Tx, userId: string): Promise<BillingWriteAccess> {
    const effective = await permissionsOf(tx, userId);
    const access = billingWriteAccessOf(effective, userId, 'customer.package');
    await requirePortalPlan(tx);
    return access;
  }

  /** The package as the writer may read it (customer.view; permissions.md §7.12). */
  private async answer(tx: Tx, access: BillingWriteAccess, customerId: string, packageId: string) {
    return present(await readPackage(tx, access.customer, customerId, packageId));
  }

  async create(
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, (tx) =>
      this.createInTx(tx, actor, customerId, rawBody, context),
    );
  }

  /** S20-03b: the whole create inside the caller's transaction; every failure throws.
   * S31-01: `pricing` (package sale of a custom package) derives the price from the lines. */
  async createInTx(
    tx: Tx,
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
    pricing?: { discountVnd: number },
  ): Promise<shared.CustomerPackage> {
    const access = await this.writeAccess(tx, actor.userId);
    const parsed = shared.createCustomerPackageBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const input =
      pricing === undefined ? unpriced(parsed.data) : priced(parsed.data, pricing.discountVnd);
    const result = await insertPackage(tx, access, customerId, input);
    if (!result.ok) throw refusal(result.code);
    const { branchId } = parsed.data;
    await this.audit.record(tx, {
      action: 'customer.package_created',
      actor: { kind: 'user', id: actor.userId },
      objectId: result.packageId,
      after: {
        customerId: result.customerId,
        branchId: branchId ?? null,
        itemCount: result.itemCount,
        totalSessions: result.totalSessions,
        ...(result.catalogPackageId !== null ? { catalogPackageId: result.catalogPackageId } : {}),
        ...(pricing !== undefined ? { discountVnd: pricing.discountVnd } : {}),
        ...(result.kind === 'time' ? { kind: result.kind } : {}),
        ...(result.validDays !== null ? { validDays: result.validDays } : {}),
      },
      ...withContext(context),
    });
    await armPackageReconcile(tx);
    return this.answer(tx, access, result.customerId, result.packageId);
  }

  /** S25-07: the active catalogue templates for the picker (customer.package + plan). */
  async listTemplates(actor: Actor): Promise<shared.CustomerPackageTemplateList> {
    return withTenant(actor.tenantId, async (tx) => {
      await this.writeAccess(tx, actor.userId);
      return shared.customerPackageTemplateListSchema.parse({ items: await listTemplates(tx) });
    });
  }

  async read(actor: Actor, customerId: string, packageId: string): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      await requirePortalPlan(tx);
      return present(await readPackage(tx, access, customerId, packageId));
    });
  }

  async update(
    actor: Actor,
    customerId: string,
    packageId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.writeAccess(tx, actor.userId);
      const parsed = shared.updateCustomerPackageBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const result = await updatePackage(tx, access, customerId, packageId, parsed.data);
      if (!result.ok) throw refusal(result.code);
      if (result.fields.length > 0) {
        await this.audit.record(tx, {
          action: 'customer.package_updated',
          actor: { kind: 'user', id: actor.userId },
          objectId: result.packageId,
          after: { customerId: result.customerId, fields: result.fields },
          ...withContext(context),
        });
        if (result.fields.includes('expires_on')) await armPackageReconcile(tx);
      }
      return this.answer(tx, access, result.customerId, result.packageId);
    });
  }

  async cancel(
    actor: Actor,
    customerId: string,
    packageId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.writeAccess(tx, actor.userId);
      const parsed = shared.cancelCustomerPackageBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const result = await cancelPackage(tx, access, customerId, packageId, parsed.data);
      if (!result.ok) throw refusal(result.code);
      await this.audit.record(tx, {
        action: 'customer.package_cancelled',
        actor: { kind: 'user', id: actor.userId },
        objectId: result.packageId,
        after: { customerId: result.customerId },
        ...withContext(context),
      });
      return this.answer(tx, access, result.customerId, result.packageId);
    });
  }

  async list(
    actor: Actor,
    customerId: string,
    rawQuery: unknown,
  ): Promise<shared.CustomerPackageList> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      await requirePortalPlan(tx);
      const parsed = shared.customerPackageListQuerySchema.safeParse(rawQuery);
      if (!parsed.success) throw badRequest();
      const { cursor, limit } = parsed.data;
      const after = cursor === undefined ? undefined : decodeBillingCursor(cursor);
      if (cursor !== undefined && after === undefined) throw badRequest();
      const page = await listPackages(tx, access, customerId, { after, limit });
      return shared.customerPackageListSchema.parse({
        items: page.items.map(present),
        nextCursor: page.nextCursor,
      });
    });
  }

  async listUsages(
    actor: Actor,
    customerId: string,
    packageId: string,
    rawQuery: unknown,
  ): Promise<shared.CustomerPackageUsageList> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      await requirePortalPlan(tx);
      const parsed = shared.customerPackageListQuerySchema.safeParse(rawQuery);
      if (!parsed.success) throw badRequest();
      const { cursor, limit } = parsed.data;
      const after = cursor === undefined ? undefined : decodeBillingCursor(cursor);
      if (cursor !== undefined && after === undefined) throw badRequest();
      const page = await listUsages(tx, access, customerId, packageId, { after, limit });
      return shared.customerPackageUsageListSchema.parse({
        items: page.items.map((usage) => ({ ...usage, reason: masked(usage.reason) })),
        nextCursor: page.nextCursor,
      });
    });
  }

  async use(
    actor: Actor,
    customerId: string,
    packageId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.writeAccess(tx, actor.userId);
      const parsed = shared.useCustomerPackageBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const result = await useManual(tx, access, customerId, packageId, parsed.data);
      if (!result.ok) throw manualRefusal(result.code);
      await this.audit.record(tx, {
        action: 'customer.package_adjusted',
        actor: { kind: 'user', id: actor.userId },
        objectId: result.packageId,
        after: {
          customerId: result.customerId,
          itemId: result.itemId,
          usageId: result.usageId,
          kind: 'manual_use',
          reversesUsageId: null,
        },
        ...withContext(context),
      });
      return this.answer(tx, access, result.customerId, result.packageId);
    });
  }

  async reverse(
    actor: Actor,
    customerId: string,
    packageId: string,
    usageId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.writeAccess(tx, actor.userId);
      const parsed = shared.reverseCustomerPackageUsageBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const result = await reverseManual(tx, access, customerId, packageId, usageId, parsed.data);
      if (!result.ok) throw manualRefusal(result.code);
      await this.audit.record(tx, {
        action: 'customer.package_adjusted',
        actor: { kind: 'user', id: actor.userId },
        objectId: result.packageId,
        after: {
          customerId: result.customerId,
          itemId: result.itemId,
          usageId: result.usageId,
          kind: 'manual_reversal',
          reversesUsageId: usageId.toLowerCase(),
        },
        ...withContext(context),
      });
      // A reversal can make an expired-or-not package usable again for the 48 h catch-up.
      await armPackageReconcile(tx);
      return this.answer(tx, access, result.customerId, result.packageId);
    });
  }
}
