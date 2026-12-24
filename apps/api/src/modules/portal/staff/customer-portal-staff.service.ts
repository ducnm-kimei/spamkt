import { randomInt } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { customerAccessOf } from '../../customer/customer-scope.js';
import { permissionsOf, scopeIn } from '../../customer/customer.service.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { PORTAL_PROOF_KEY } from '../auth/customer-auth.service.js';
import {
  issueCode,
  lockCodeIdentity,
  readRetainedCode,
} from '../auth/customer-proof.repository.js';
import { revokeSessions } from '../auth/customer-session.repository.js';
import { portalState, requirePortalAvailable, requirePortalPlan } from '../portal-gate.js';
import * as repo from './customer-portal-staff.repository.js';

type Actor = { tenantId: string; userId: string };
const denied = () => new AppException(403, PERMISSION_DENIED);
const noPhone = () =>
  new AppException(409, shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CUSTOMER_NO_PHONE);
const phoneRequired = () =>
  new AppException(409, shared.PORTAL_STAFF_ERROR_CODES.PORTAL_PHONE_REQUIRED);
const notApplicable = () =>
  new AppException(409, shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CODE_NOT_APPLICABLE);

const codeUnavailable = () =>
  new AppException(409, shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CODE_UNAVAILABLE);

export const CUSTOMER_CODE_LIMIT = 5;
export const USER_CODE_LIMIT = 30;

@Injectable()
export class CustomerPortalStaffService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(PORTAL_PROOF_KEY) private readonly proofKey: KeyObject,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  status(actor: Actor, id: string): Promise<shared.PortalStaffStatus> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      await requirePortalPlan(tx);
      const customerId = await repo.assertInScope(tx, access, undefined, id);
      const state = await portalState(tx);
      if (state === 'plan_missing')
        throw new AppException(403, shared.PORTAL_ERROR_CODES.PORTAL_DISABLED);
      const row = await repo.statusOf(tx, customerId);
      const phones = await repo.phonesOf(tx, customerId);
      return shared.portalStaffStatusSchema.parse({
        state,
        hasAccount: row.hasAccount,
        used: row.hasAccount,
        lastLoginAt: row.last?.toISOString() ?? null,
        liveSessions: row.live,
        phones: phones.map((phone) => ({
          identityId: phone.identityId,
          masked: shared.maskPhone(phone.e164),
        })),
      });
    });
  }

  issue(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.PortalStaffCode> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const invite = scopeIn(effective, 'customer.portal_invite');
      if (invite === undefined) throw denied();
      const access = customerAccessOf(effective, actor.userId);
      await requirePortalPlan(tx);
      const customerId = await repo.assertInScope(tx, access, invite, id);
      await requirePortalAvailable(tx);
      const body = shared.portalStaffCodeBodySchema.safeParse(rawBody);
      if (!body.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const { purpose } = body.data;
      const phones = await repo.phonesOf(tx, customerId);
      if (phones.length === 0) throw noPhone();
      let chosen: repo.CustomerPhoneRow;
      if (body.data.phoneIdentityId !== undefined) {
        const wanted = body.data.phoneIdentityId.toLowerCase();
        const found = phones.find((phone) => phone.identityId.toLowerCase() === wanted);
        if (found === undefined) throw scopedNotFound();
        chosen = found;
      } else {
        if (phones.length > 1) throw phoneRequired();
        chosen = phones[0]!;
      }
      const e164 = shared.normalizePhone(chosen.e164);
      if (e164 === undefined) throw noPhone();
      const bidx = chosen.bidx;
      await repo.lockIssuers(tx, actor.tenantId, actor.userId, customerId);
      await lockCodeIdentity(tx, actor.tenantId, bidx, purpose);
      const account = await repo.accountOfPhone(tx, bidx);
      if (purpose === 'register') {
        if (account !== undefined) throw notApplicable();
      } else if (
        account === undefined ||
        account.customerId.toLowerCase() !== customerId.toLowerCase()
      ) {
        throw notApplicable();
      }
      const recent = await repo.recentCounterCodes(tx, actor.userId, customerId);
      const overCustomer = recent.byCustomer >= CUSTOMER_CODE_LIMIT;
      const overUser = recent.byUser >= USER_CODE_LIMIT;
      if (overCustomer || overUser) {
        const waits = [
          ...(overCustomer && recent.secCustomer !== null ? [recent.secCustomer] : []),
          ...(overUser && recent.secUser !== null ? [recent.secUser] : []),
        ];
        const retryAfter = Math.max(1, ...waits);
        throw new AppException(429, shared.API_ERROR_CODES.TOO_MANY_REQUESTS, undefined, {
          retryAfter,
        });
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const codeId = await issueCode(tx, this.crypto, this.proofKey, {
        tenantId: actor.tenantId,
        phoneE164: new Sensitive(e164),
        purpose,
        source: 'counter',
        code,
        issuedBy: actor.userId,
        customerId,
        lifetimeMinutes: 15,
        retainCode: true,
        ...(purpose === 'reset' && account !== undefined ? { customerAccountId: account.id } : {}),
      });
      await this.audit.record(tx, {
        action: 'portal.code_issued',
        actor: { kind: 'user', id: actor.userId },
        objectId: codeId,
        after: { purpose, source: 'counter', customerId, origin: 'customer' },
        ...(context === undefined ? {} : { context }),
      });
      const expires = await repo.codeExpiry(tx, codeId);
      if (expires === undefined) throw new AppException(500, shared.API_ERROR_CODES.INTERNAL_ERROR);
      return shared.portalStaffCodeSchema.parse({
        codeId,
        purpose,
        expiresAt: expires.toISOString(),
        masked: shared.PORTAL_STAFF_CODE_MASKED,
        phoneMasked: shared.maskPhone(e164),
      });
    });
  }

  /** S24-03a2: returns the retained counter code to a holder of customer.portal_code_view, audited. */
  reveal(
    actor: Actor,
    id: string,
    codeId: string,
    context?: AuditContext,
  ): Promise<shared.PortalStaffCodeReveal> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const view = scopeIn(effective, 'customer.portal_code_view');
      if (view === undefined) throw denied();
      const access = customerAccessOf(effective, actor.userId);
      await requirePortalPlan(tx);
      const customerId = await repo.assertInScope(tx, access, view, id);
      await requirePortalAvailable(tx);
      if (!z.uuid().safeParse(codeId).success) throw scopedNotFound();
      const found = await readRetainedCode(tx, this.crypto, actor.tenantId, customerId, codeId);
      if (found === undefined) throw scopedNotFound();
      if (found === 'gone') throw codeUnavailable();
      await this.audit.record(tx, {
        action: 'portal.code_revealed',
        actor: { kind: 'user', id: actor.userId },
        objectId: codeId,
        after: { customerId },
        ...(context === undefined ? {} : { context }),
      });
      return shared.portalStaffCodeRevealSchema.parse({
        code: found.code,
        expiresAt: found.expiresAt.toISOString(),
      });
    });
  }

  revoke(actor: Actor, id: string): Promise<shared.PortalStaffRevoke> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const invite = scopeIn(effective, 'customer.portal_invite');
      if (invite === undefined) throw denied();
      const access = customerAccessOf(effective, actor.userId);
      await requirePortalPlan(tx);
      const customerId = await repo.assertInScope(tx, access, invite, id);
      const revoked = await revokeSessions(tx, {
        where: { customerId },
        reason: 'staff',
        actor: { kind: 'user', id: actor.userId },
      });
      return shared.portalStaffRevokeSchema.parse({ revoked });
    });
  }
}
