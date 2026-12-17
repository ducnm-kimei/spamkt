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
import { requirePortalPlan } from '../../portal/portal-gate.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
} from '../billing/customer-billing.repository.js';
import { customerAccessOf } from '../customer-scope.js';
import { permissionsOf } from '../customer.service.js';
import {
  cancelPackage,
  insertPackage,
  type PackageRefusal,
  readPackage,
  updatePackage,
} from './customer-package.repository.js';

type Actor = { tenantId: string; userId: string };
const CODES = shared.CUSTOMER_PACKAGE_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });

function refusal(code: PackageRefusal): AppException {
  switch (code) {
    case 'EXPIRES_ON_PAST':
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
  }
}

const masked = (text: string | null) => (text === null ? null : shared.maskPhonesInText(text));

function present(pkg: shared.CustomerPackage): shared.CustomerPackage {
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
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.writeAccess(tx, actor.userId);
      const parsed = shared.createCustomerPackageBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const result = await insertPackage(tx, access, customerId, parsed.data);
      if (!result.ok) throw refusal(result.code);
      const { items, branchId } = parsed.data;
      await this.audit.record(tx, {
        action: 'customer.package_created',
        actor: { kind: 'user', id: actor.userId },
        objectId: result.packageId,
        after: {
          customerId: result.customerId,
          branchId: branchId ?? null,
          itemCount: items.length,
          totalSessions: items.reduce((sum, item) => sum + item.sessionsIncluded, 0),
        },
        ...withContext(context),
      });
      return this.answer(tx, access, result.customerId, result.packageId);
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
}
