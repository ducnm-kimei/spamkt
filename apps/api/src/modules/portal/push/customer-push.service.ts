// S12-03b: a customer registers, removes and reads the Web Push device of their CURRENT session
// (CLAUDE.md invariants 1, 7, 8; brainstorm US-PUSH). Principal from the session guard only: no id
// from a body or path. Endpoint and keys are encrypted after the row id (the AAD) is chosen and are
// never logged, audited or returned; the audit carries ids and the closed `action` enum only.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  PORTAL_AUTH_ERROR_CODES,
  PUSH_DEVICE_MAX,
  type CustomerPushStatus,
  type PushSubscribeRequest,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { API_CONFIG, type ApiConfig } from '../../../platform/config/config.module.js';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { readKeyVersion } from '../../../platform/crypto/envelope.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import type { CustomerPrincipal } from '../auth/customer-session.guard.js';
import * as repo from './customer-push.repository.js';

@Injectable()
export class CustomerPushService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  private changed(
    tx: Tx,
    principal: CustomerPrincipal,
    objectId: string,
    action: 'registered' | 'removed',
  ) {
    return this.audit.record(tx, {
      action: 'portal.push_subscription_changed',
      actor: { kind: 'customer', id: principal.customerId },
      objectId,
      after: { action },
    });
  }

  async register(principal: CustomerPrincipal, input: PushSubscribeRequest): Promise<void> {
    const { tenantId } = principal;
    await withTenant(tenantId, async (tx) => {
      // Lock order: session -> account -> subscription (same as the repository's comment; customer
      // merge locks the session before the account, so the reverse order would deadlock).
      if (!(await repo.lockLiveSession(tx, principal.sessionId, principal.accountId))) {
        throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
      }
      await repo.lockAccount(tx, principal.accountId);
      const value = new Sensitive(input.subscription.endpoint);
      let hex = await this.crypto.blindIndex(tx, tenantId, value, 'customer_push_endpoint');
      if (hex === null) {
        await this.crypto.initialize(tx, tenantId);
        hex = await this.crypto.blindIndex(tx, tenantId, value, 'customer_push_endpoint');
      }
      if (hex === null) throw new AppException(500, API_ERROR_CODES.INTERNAL_ERROR);
      const endpointBidx = Buffer.from(hex, 'hex');
      for (let attempt = 0; attempt < 2; attempt++) {
        let found = await repo.findByBidxForUpdate(tx, endpointBidx);
        // The endpoint of another session (any account): that device is gone from there. Bindings
        // are immutable, so the row is replaced by a new one (new id, new AAD) for this session.
        if (found !== undefined && found.sessionId !== principal.sessionId) {
          await repo.deleteById(tx, found.id);
          found = undefined;
        }
        const id = found?.id ?? uuidv7();
        const encrypt = (column: string, text: string) =>
          this.crypto.encrypt(
            tx,
            tenantId,
            `customer_push_subscriptions.${column}:${id}`,
            new Sensitive(Buffer.from(text, 'utf8')),
          );
        const endpointEnc = await encrypt('endpoint_enc', input.subscription.endpoint);
        const p256dhEnc = await encrypt('p256dh_enc', input.subscription.keys.p256dh);
        const authEnc = await encrypt('auth_enc', input.subscription.keys.auth);
        const keyVersion = readKeyVersion(endpointEnc);
        if (readKeyVersion(p256dhEnc) !== keyVersion || readKeyVersion(authEnc) !== keyVersion) {
          throw new Error('customer push encryption version mismatch');
        }
        const row: repo.CustomerSubscriptionRow = {
          id,
          accountId: principal.accountId,
          sessionId: principal.sessionId,
          endpointEnc,
          p256dhEnc,
          authEnc,
          keyVersion,
          endpointBidx,
        };
        if (found !== undefined) await repo.updateSubscription(tx, id, row);
        else if (!(await repo.insertSubscription(tx, row))) continue;
        await repo.deleteBySessionExcept(tx, principal.sessionId, id);
        await repo.evictBeyond(tx, principal.accountId, PUSH_DEVICE_MAX, id);
        await this.changed(tx, principal, id, 'registered');
        return;
      }
      throw new AppException(409, API_ERROR_CODES.CONFLICT);
    });
  }

  async unsubscribe(principal: CustomerPrincipal): Promise<void> {
    await withTenant(principal.tenantId, async (tx) => {
      for (const id of await repo.deleteBySession(tx, principal.sessionId))
        await this.changed(tx, principal, id, 'removed');
    });
  }

  async status(principal: CustomerPrincipal): Promise<CustomerPushStatus> {
    const subscribed = await withTenant(principal.tenantId, (tx) =>
      repo.existsForSession(tx, principal.sessionId),
    );
    return { vapidPublicKey: this.config.push?.publicKey ?? null, subscribed };
  }
}
