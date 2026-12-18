// S24-03a3: staff send a portal counter code to the customer from a 1-1 Zalo conversation
// (CLAUDE.md invariants 1, 2, 5, 6, 7, 8). The server issues a 5-minute counter code, seals
// {code, uid: conversations.thread_id} for the gateway of the conversation's own account and hands
// it to the verification lane (never the chat send path). No transaction is open across the
// delivery. The reply, the audit rows and the logs never carry the code or the uid; the staff read
// the code only through the audited reveal. A definite "not sent" invalidates the code.
import { randomInt } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import type { Redis } from 'ioredis';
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
import {
  classifyDelivery,
  type DeliveryInput,
  type DeliveryOutcome,
  type DeliveryTiming,
  deliverCode,
} from '../auth/code-delivery.client.js';
import { PORTAL_PROOF_KEY } from '../auth/customer-auth.service.js';
import {
  invalidateCodeById,
  issueCode,
  lockCodeIdentity,
} from '../auth/customer-proof.repository.js';
import { requirePortalAvailable, requirePortalPlan } from '../portal-gate.js';
import * as repo from './customer-portal-staff.repository.js';
import { CUSTOMER_CODE_LIMIT, USER_CODE_LIMIT } from './customer-portal-staff.service.js';

type Actor = { tenantId: string; userId: string };

export const TENANT_CODE_LIMIT = 200;
/** In-flight deliveries (each waits up to the result window), per tenant and in total. */
export const DELIVERY_LIMITS = { perTenant: 4, total: 32 } as const;
export const DELIVERY_TIMING: DeliveryTiming = {
  acceptMs: shared.ZALO_SEND_ACCEPT_MS,
  resultMs: 20_000,
};

const denied = () => new AppException(403, PERMISSION_DENIED);
const conflict = (code: string) => new AppException(409, code);
const tooMany = (retryAfter: number) =>
  new AppException(429, shared.API_ERROR_CODES.TOO_MANY_REQUESTS, undefined, { retryAfter });

/** The only door to the core delivery client from the staff side; tests replace `deliver`. */
export class PortalCodeDeliverer {
  constructor(private readonly redis: Redis) {}
  deliver(input: DeliveryInput, timing: DeliveryTiming): Promise<DeliveryOutcome> {
    return deliverCode(this.redis, input, timing);
  }
}

@Injectable()
export class ConversationPortalCodeService {
  readonly #perTenant = new Map<string, number>();
  #total = 0;

  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(PORTAL_PROOF_KEY) private readonly proofKey: KeyObject,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PortalCodeDeliverer) private readonly deliverer: PortalCodeDeliverer,
  ) {}

  #take(tenantId: string): void {
    const mine = this.#perTenant.get(tenantId) ?? 0;
    if (this.#total >= DELIVERY_LIMITS.total || mine >= DELIVERY_LIMITS.perTenant) throw tooMany(5);
    this.#total += 1;
    this.#perTenant.set(tenantId, mine + 1);
  }

  #release(tenantId: string): void {
    this.#total -= 1;
    const left = (this.#perTenant.get(tenantId) ?? 1) - 1;
    if (left <= 0) this.#perTenant.delete(tenantId);
    else this.#perTenant.set(tenantId, left);
  }

  async issue(
    actor: Actor,
    conversationId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.PortalConversationCode> {
    this.#take(actor.tenantId);
    try {
      return await this.#issue(actor, conversationId, rawBody, context);
    } finally {
      this.#release(actor.tenantId);
    }
  }

  async #issue(
    actor: Actor,
    conversationId: string,
    rawBody: unknown,
    context: AuditContext | undefined,
  ): Promise<shared.PortalConversationCode> {
    const issued = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const invite = scopeIn(effective, 'customer.portal_invite');
      const send = scopeIn(effective, 'chat.send');
      if (invite === undefined || send === undefined) throw denied();
      await requirePortalPlan(tx);
      const conv = await repo.conversationForCode(tx, actor.userId, send, conversationId);
      if (conv === undefined) throw scopedNotFound();
      if (conv.threadType !== 'user' || conv.customerId === null) {
        throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CONVERSATION_NOT_ELIGIBLE);
      }
      const customerId = await repo.assertInScope(
        tx,
        customerAccessOf(effective, actor.userId),
        invite,
        conv.customerId,
      );
      await requirePortalAvailable(tx);
      const body = shared.portalConversationCodeBodySchema.safeParse(rawBody);
      if (!body.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const { purpose } = body.data;
      if (body.data.confirmedCustomerId.toLowerCase() !== customerId.toLowerCase()) {
        throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CONFIRM_MISMATCH);
      }
      if (
        conv.kind !== 'zalo_personal' ||
        conv.lifecycle !== 'active' ||
        conv.desiredState !== 'running' ||
        conv.sessionState !== 'connected'
      ) {
        throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CHANNEL_UNAVAILABLE);
      }
      const phones = await repo.phonesOf(tx, customerId);
      if (phones.length === 0)
        throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CUSTOMER_NO_PHONE);
      let chosen: repo.CustomerPhoneRow;
      if (body.data.phoneIdentityId !== undefined) {
        const wanted = body.data.phoneIdentityId.toLowerCase();
        const found = phones.find((phone) => phone.identityId.toLowerCase() === wanted);
        if (found === undefined) throw scopedNotFound();
        chosen = found;
      } else {
        if (phones.length > 1)
          throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_PHONE_REQUIRED);
        chosen = phones[0]!;
      }
      const e164 = shared.normalizePhone(chosen.e164);
      if (e164 === undefined)
        throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CUSTOMER_NO_PHONE);
      const bidx = chosen.bidx;
      await repo.lockIssuers(tx, actor.tenantId, actor.userId, customerId);
      await repo.lockTenantIssuers(tx, actor.tenantId);
      await lockCodeIdentity(tx, actor.tenantId, bidx, purpose);
      const account = await repo.accountOfPhone(tx, bidx);
      if (purpose === 'register') {
        if (account !== undefined)
          throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CODE_NOT_APPLICABLE);
      } else if (
        account === undefined ||
        account.customerId.toLowerCase() !== customerId.toLowerCase()
      ) {
        throw conflict(shared.PORTAL_STAFF_ERROR_CODES.PORTAL_CODE_NOT_APPLICABLE);
      }
      const wait = await repo.resendWaitSeconds(tx, customerId);
      const recent = await repo.recentCounterCodes(tx, actor.userId, customerId);
      const tenant = await repo.tenantCounterCodes(tx);
      const overCustomer = recent.byCustomer >= CUSTOMER_CODE_LIMIT;
      const overUser = recent.byUser >= USER_CODE_LIMIT;
      const overTenant = tenant.n >= TENANT_CODE_LIMIT;
      if (wait !== null || overCustomer || overUser || overTenant) {
        throw tooMany(
          Math.max(
            1,
            ...(wait === null ? [] : [wait]),
            ...(overCustomer && recent.secCustomer !== null ? [recent.secCustomer] : []),
            ...(overUser && recent.secUser !== null ? [recent.secUser] : []),
            ...(overTenant && tenant.sec !== null ? [tenant.sec] : []),
          ),
        );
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
        lifetimeMinutes: 5,
        retainCode: true,
        ...(purpose === 'reset' && account !== undefined ? { customerAccountId: account.id } : {}),
      });
      const raw = Buffer.from(JSON.stringify({ code, uid: conv.threadId }));
      let sealed: Buffer;
      try {
        sealed = await this.crypto.encrypt(
          tx,
          actor.tenantId,
          shared.zaloVerifyBinding(codeId),
          new Sensitive(raw),
        );
      } finally {
        raw.fill(0);
      }
      await this.audit.record(tx, {
        action: 'portal.code_issued',
        actor: { kind: 'user', id: actor.userId },
        objectId: codeId,
        after: {
          purpose,
          source: 'counter',
          customerId,
          origin: 'conversation',
          conversationId,
          confirmedBy: actor.userId,
        },
        ...(context === undefined ? {} : { context }),
      });
      const expires = await repo.codeExpiry(tx, codeId);
      if (expires === undefined) throw new AppException(500, shared.API_ERROR_CODES.INTERNAL_ERROR);
      return { codeId, sealed, accountId: conv.accountId, expiresAt: expires };
    });

    // Outside any transaction: the delivery waits on the gateway. A throw leaves the code live
    // only when the gateway may hold the command; deliverCode throws before any I/O, so that is
    // a definite "not sent".
    let delivery: shared.PortalDeliveryResult;
    try {
      delivery = classifyDelivery(
        await this.deliverer.deliver(
          {
            tenantId: actor.tenantId,
            channelAccountId: issued.accountId,
            requestId: issued.codeId,
            sealed: issued.sealed,
          },
          DELIVERY_TIMING,
        ),
      );
    } catch {
      delivery = 'not_sent';
    }

    await withTenant(actor.tenantId, async (tx) => {
      if (delivery === 'not_sent') await invalidateCodeById(tx, issued.codeId);
      await this.audit.record(tx, {
        action: 'portal.code_delivered',
        actor: { kind: 'user', id: actor.userId },
        objectId: issued.codeId,
        after: { origin: 'conversation', delivery },
        ...(context === undefined ? {} : { context }),
      });
    }).catch(() => undefined);

    return shared.portalConversationCodeSchema.parse({
      codeId: issued.codeId,
      expiresAt: issued.expiresAt.toISOString(),
      masked: shared.PORTAL_STAFF_CODE_MASKED,
      delivery,
    });
  }
}
