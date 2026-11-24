// S6-06c; permissions.md 7.6, Q-51 (a): staff opt-out / opt-in of a customer. One withTenant per
// call, permissions re-read in it (customer.edit and customer.view: 403); the customer must be
// unmerged and in the customer.edit and customer.view scope (any miss: the same 404). The write,
// its audit row and outbox event come from applyOptOutChange in the same transaction; a repeat to
// the same state writes nothing and answers 200. Answers the masked profile. Ids and codes only.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { customerAccessOf } from './customer-scope.js';
import { detailIn, maskedDetail, permissionsOf } from './customer.service.js';
import { editScopeOf } from './customer-write.service.js';
import { findEditableCustomer } from './definitions.repository.js';
import { applyOptOutChange, type OptOutChange } from './opt-out-write.repository.js';

type Actor = { tenantId: string; userId: string };

@Injectable()
export class OptOutService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  optOut(actor: Actor, id: string, rawBody: unknown, context?: AuditContext) {
    const parsed = shared.customerOptOutBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    return this.change(actor, id, context, (actorUserId) => ({
      action: 'opted_out',
      source: 'staff',
      reasonCode: parsed.data.reasonCode,
      actorUserId,
    }));
  }

  optIn(actor: Actor, id: string, rawBody: unknown, context?: AuditContext) {
    const parsed = shared.customerOptInBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    return this.change(actor, id, context, (actorUserId) => ({
      action: 'opted_in',
      source: 'staff',
      reasonCode: parsed.data.reasonCode,
      actorUserId,
    }));
  }

  private async change(
    actor: Actor,
    id: string,
    context: AuditContext | undefined,
    changeOf: (actorUserId: string) => OptOutChange,
  ): Promise<shared.CustomerDetail> {
    const row = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const edit = editScopeOf(effective);
      const access = customerAccessOf(effective, actor.userId);
      const customerId = await findEditableCustomer(tx, access, edit, id);
      await applyOptOutChange(tx, this.audit, customerId, changeOf(actor.userId), context);
      return detailIn(tx, effective, actor.userId, customerId);
    });
    return maskedDetail(row);
  }
}
