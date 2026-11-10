// S3-11b; US-CUS-05; brainstorm §4 items 1-2; CLAUDE.md invariants 1, 2, 5, 7, 8.
// never logs: no phone, no name. Each call reloads permissions in one withTenant. A known
// duplicate commits its claim before the service throws the identical, visibility-free 409.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { customerAccessOf } from './customer-scope.js';
import { detailIn, maskedDetail, permissionsOf } from './customer.service.js';
import { editScopeOf, phoneBlindIndex } from './customer-write.service.js';
import { findEditableCustomer } from './definitions.repository.js';
import * as repo from './customer-identity.repository.js';

type Actor = { tenantId: string; userId: string };
const phoneExists = () => new AppException(409, shared.CUSTOMER_ERROR_CODES.PHONE_EXISTS);
const parsePhone = (body: unknown) => {
  const parsed = shared.customerPhoneBodySchema.safeParse(body);
  const e164 = parsed.success ? shared.normalizePhone(parsed.data.phone) : undefined;
  if (e164 === undefined) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
  return e164;
};

@Injectable()
export class CustomerIdentityService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CryptoService) private readonly crypto: CryptoService,
  ) {}

  addPhone(actor: Actor, id: string, body: unknown, context?: AuditContext) {
    return this.write(actor, id, parsePhone(body), undefined, context);
  }
  changePhone(actor: Actor, id: string, identityId: string, body: unknown, context?: AuditContext) {
    return this.write(actor, id, parsePhone(body), identityId, context);
  }

  private async write(
    actor: Actor,
    id: string,
    e164: string,
    identityId: string | undefined,
    context?: AuditContext,
  ): Promise<shared.CustomerDetail> {
    const result = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const edit = editScopeOf(effective);
      const customerId = await findEditableCustomer(
        tx,
        customerAccessOf(effective, actor.userId),
        edit,
        id,
      );
      const previous =
        identityId === undefined
          ? undefined
          : await repo.findPhoneIdentity(tx, customerId, identityId);
      if (identityId !== undefined && previous === undefined) throw scopedNotFound();
      const bidx = await phoneBlindIndex(this.crypto, tx, actor.tenantId, e164);
      const ok = async () => ({
        kind: 'ok' as const,
        row: await detailIn(tx, effective, actor.userId, customerId),
      });
      if (previous?.bidx.equals(bidx)) return ok();
      const holder = await repo.phoneHolder(tx, bidx);
      if (identityId === undefined && holder === customerId) return ok();
      const conflict = async () => {
        await repo.insertPhoneClaim(tx, { customerId, bidx, userId: actor.userId });
        return { kind: 'conflict' as const };
      };
      if (holder === customerId) throw phoneExists(); // another identity of this customer
      if (holder !== undefined) return conflict();
      if (
        identityId === undefined &&
        (await repo.countPhones(tx, customerId)) >= shared.CUSTOMER_PHONE_MAX
      )
        throw new AppException(409, shared.CUSTOMER_ERROR_CODES.PHONE_LIMIT_REACHED);
      const newId = await repo.writePhoneIdentity(
        tx,
        { customerId, e164, bidx, createdAt: previous?.createdAt },
        previous?.id,
      );
      if (newId === undefined) {
        const winner = await repo.phoneHolder(tx, bidx);
        if (winner === customerId) {
          if (previous !== undefined) throw phoneExists();
          return ok();
        }
        // Keep the evidence even if the winning identity was removed before this re-read.
        return conflict();
      }
      await this.record(
        tx,
        actor,
        customerId,
        previous === undefined ? 'added' : 'changed',
        newId,
        context,
        previous?.id,
      );
      return ok();
    });
    if (result.kind === 'conflict') throw phoneExists();
    return maskedDetail(result.row);
  }

  async removePhone(
    actor: Actor,
    id: string,
    identityId: string,
    context?: AuditContext,
  ): Promise<void> {
    await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const edit = editScopeOf(effective);
      const customerId = await findEditableCustomer(
        tx,
        customerAccessOf(effective, actor.userId),
        edit,
        id,
      );
      const identity = await repo.findPhoneIdentity(tx, customerId, identityId);
      if (identity === undefined) throw scopedNotFound();
      await repo.deletePhoneIdentity(tx, identity.id);
      await this.record(tx, actor, customerId, 'removed', identity.id, context);
    });
  }

  private record(
    tx: Tx,
    actor: Actor,
    customerId: string,
    action: 'added' | 'changed' | 'removed',
    identityId: string,
    context?: AuditContext,
    previousIdentityId?: string,
  ) {
    return this.audit.record(tx, {
      action: 'customer.identity_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: customerId,
      after: {
        action,
        kind: 'phone',
        identityId,
        ...(previousIdentityId === undefined ? {} : { previousIdentityId }),
      },
      ...(context === undefined ? {} : { context }),
    });
  }
}
