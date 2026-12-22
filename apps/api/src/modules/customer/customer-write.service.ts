// S3-10d; US-CUS-02/03; permissions.md §5, §7.1 item 2h; brainstorm §3 items 12-13; CLAUDE.md
// invariants 1, 2, 3, 6, 7, 8. One withTenant per call; permissions re-read in it (customer.edit
// and customer.view: 403). Edit: the scoped, locked, unmerged customer (404), optimistic version
// (409), only the columns that really change, one customer.updated audit row (column names and
// codes). Create: customers have no branch column, customer.view `all` or `assigned` (else 403), the
// phone by blind index (409 PHONE_EXISTS rolls everything back, no id), the creator as `sale`
// without `all`, one customer.created audit row. Answers the masked profile read in the same
// transaction. Nothing logged: no name, address, birth date, phone or custom value leaves here.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { type AuditContext, CUSTOMER_UPDATED_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { customerAccessOf } from './customer-scope.js';
import { detailIn, maskedDetail, permissionsOf, scopeIn } from './customer.service.js';
import * as repo from './customer-write.repository.js';
import { insertSelfSaleAssignee } from '../chat/assignees/assignee-writes.js';
import { findEditableCustomer, listFieldDefs } from './definitions.repository.js';

type Actor = { tenantId: string; userId: string };
type Column = (typeof CUSTOMER_UPDATED_FIELDS)[number];
const CODES = shared.CUSTOMER_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const fieldInvalid = () => new AppException(400, CODES.CUSTOM_FIELD_INVALID);
const versionConflict = () => new AppException(409, CODES.VERSION_CONFLICT);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** customer.edit and customer.view (403, in that order); returns the verified edit scope. */
export function editScopeOf(effective: shared.EffectivePermissions) {
  const edit = scopeIn(effective, 'customer.edit');
  if (edit === undefined || shared.scopeOf(effective, 'customer.view') === undefined)
    throw new AppException(403, PERMISSION_DENIED);
  return edit;
}

@Injectable()
export class CustomerWriteService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CryptoService) private readonly crypto: CryptoService,
  ) {}

  async update(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerDetail> {
    const parsed = shared.updateCustomerBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const body = parsed.data;
    const row = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const edit = editScopeOf(effective);
      const access = customerAccessOf(effective, actor.userId);
      const customerId = await findEditableCustomer(tx, access, edit, id);
      const current = await repo.findEditableRow(tx, customerId);
      if (current === undefined) throw scopedNotFound();
      if (current.version !== body.version) throw versionConflict();
      const { patch, fields, customFieldKeys } = await this.changesOf(tx, current, body);
      if (fields.length > 0) {
        const written = await repo
          .updateCustomer(tx, customerId, body.version, patch)
          .catch((error: unknown) => {
            throw repo.isCustomFieldsTooLarge(error) ? fieldInvalid() : error;
          });
        if (!written) throw versionConflict();
        // tier/stage are closed codes (the S3-13 timeline), only on the side pairs that changed.
        const { tier, stage } = patch;
        const names = { fields, customFieldKeys };
        await this.audit.record(tx, {
          action: 'customer.updated',
          actor: { kind: 'user', id: actor.userId },
          objectId: customerId,
          before: {
            ...names,
            ...(tier && { tier: current.tier }),
            ...(stage && { stage: current.stage }),
          },
          after: { ...names, ...(tier && { tier }), ...(stage && { stage }) },
          ...withContext(context),
        });
      }
      return detailIn(tx, effective, actor.userId, customerId);
    });
    return maskedDetail(row);
  }

  /** The columns of `body` that differ from the locked row, in audit order; custom fields
   * checked against the tenant's definitions (400) and compared key by key. */
  private async changesOf(tx: Tx, current: repo.EditableRow, body: shared.UpdateCustomerBody) {
    const patch: repo.CustomerPatch = {};
    const asked: Partial<Record<Column, unknown>> = {
      full_name: body.fullName,
      customer_code: body.customerCode,
      birth_date: body.birthDate,
      gender: body.gender,
      address: body.address,
      tier: body.tier,
      stage: body.stage,
    };
    for (const [column, value] of Object.entries(asked) as [Column, unknown][])
      if (value !== undefined && !sameValue(value, current[column]))
        Object.assign(patch, { [column]: value });
    let customFieldKeys: string[] = [];
    if (body.customFields !== undefined) {
      const check = shared.validateCustomFieldValues(await listFieldDefs(tx), body.customFields);
      if (!check.ok) throw fieldInvalid();
      const stored = current.custom_fields;
      const set = Object.fromEntries(
        Object.entries(check.set).filter(([key, value]) => !sameValue(stored[key], value)),
      );
      const unset = check.unset.filter((key) => Object.hasOwn(stored, key));
      customFieldKeys = [...Object.keys(set), ...unset].sort();
      if (customFieldKeys.length > 0) patch.custom_fields = { set, unset };
    }
    const fields = CUSTOMER_UPDATED_FIELDS.filter((column) => patch[column] !== undefined);
    return { patch, fields, customFieldKeys };
  }

  async create(
    actor: Actor,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerDetail> {
    const parsed = shared.createCustomerBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const body = parsed.data;
    const e164 = body.phone === undefined ? undefined : shared.normalizePhone(body.phone);
    if (body.phone !== undefined && e164 === undefined) throw badRequest();
    const row = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      editScopeOf(effective);
      // ADR 0003 M6/M19: the new customer has no branch column and no history, so only `all`
      // or `assigned` (the creator becomes the sale) can read it back; `branch` alone: 403.
      const view = scopeIn(effective, 'customer.view');
      if (view === undefined || (!view.all && !view.assigned))
        throw new AppException(403, PERMISSION_DENIED);
      const customerId = await repo.insertManualCustomer(tx, {
        fullName: body.fullName,
        customerCode: body.customerCode,
        gender: body.gender,
        birthDate: body.birthDate,
        address: body.address,
      });
      if (e164 !== undefined) {
        const bidx = await phoneBlindIndex(this.crypto, tx, actor.tenantId, e164);
        await repo.insertPhoneIdentity(tx, { customerId, e164, bidx }).catch((error: unknown) => {
          throw repo.isPhoneTaken(error) ? new AppException(409, CODES.PHONE_EXISTS) : error;
        });
      }
      const actorRef = { kind: 'user', id: actor.userId } as const;
      // M6: a branch scope cannot reach a customer without history, so without `all` the creator
      // becomes the sale, or could not read back the customer just created.
      if (!view.all) {
        await insertSelfSaleAssignee(tx, customerId, actor.userId);
        await this.audit.record(tx, {
          action: 'customer.assignee_added',
          actor: actorRef,
          objectId: customerId,
          after: { userId: actor.userId, kind: 'sale', mode: 'auto' },
          ...withContext(context),
        });
      }
      await this.audit.record(tx, {
        action: 'customer.created',
        actor: actorRef,
        objectId: customerId,
        after: { source: 'manual', withPhone: e164 !== undefined },
        ...withContext(context),
      });
      return detailIn(tx, effective, actor.userId, customerId);
    });
    return maskedDetail(row);
  }
}

/** The tenant's phone blind index, its root created on first use (khuôn seed.ts). */
export async function phoneBlindIndex(
  crypto: CryptoService,
  tx: Tx,
  tenantId: string,
  e164: string,
): Promise<Buffer> {
  const value = new Sensitive(e164);
  let hex = await crypto.blindIndex(tx, tenantId, value, 'phone');
  if (hex === null) {
    await crypto.initialize(tx, tenantId);
    hex = await crypto.blindIndex(tx, tenantId, value, 'phone');
  }
  if (hex === null) throw new AppException(500, shared.API_ERROR_CODES.INTERNAL_ERROR);
  return Buffer.from(hex, 'hex');
}
