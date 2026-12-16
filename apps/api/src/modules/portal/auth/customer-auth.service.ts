// Customer-portal login, logout and me (S11-03b; CLAUDE.md invariants 1, 7, 8). One refusal for
// every failed login (unknown or malformed phone, no credential, wrong password, locked), after the
// same Argon2 work. Failure counters and the lockout commit with the refusal (login returns
// 'invalid', it never throws inside the transaction). The phone is never logged or audited.
import { Inject, Injectable } from '@nestjs/common';
import {
  maskPhone,
  normalizePhone,
  type PortalAuthLoginRequest,
  type PortalMeResponse,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { type ApiConfig, API_CONFIG } from '../../../platform/config/config.module.js';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import { withTenant } from '../../../platform/db/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { clearExpiredLock, isLocked, nextFailureState } from '../../auth/credentials.repository.js';
import { PasswordService } from '../../auth/password.service.js';
import { requirePortalAvailable } from '../portal-gate.js';
import {
  findLoginState,
  recordLoginFailure,
  recordLoginSuccess,
} from './customer-credentials.repository.js';
import { accountPhoneBinding, newSecretToken } from './customer-proof-crypto.js';
import { insertSession, revokeSession } from './customer-session.repository.js';
import type { CustomerPrincipal } from './customer-session.guard.js';

@Injectable()
export class CustomerAuthService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  /** 404 PORTAL_UNAVAILABLE unless the tenant's portal is available now. */
  gate(tenantId: string): Promise<void> {
    return withTenant(tenantId, requirePortalAvailable);
  }

  /** A new session token (to set as the cookie), or 'invalid' for any refusal. */
  async login(
    tenantId: string,
    input: PortalAuthLoginRequest,
  ): Promise<{ token: string } | 'invalid'> {
    const e164 = normalizePhone(input.phone);
    if (e164 === undefined) {
      await this.passwords.verify(undefined, input.password);
      return 'invalid';
    }
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const hex = await this.crypto.blindIndex(tx, tenantId, new Sensitive(e164), 'phone');
      const state = hex === null ? undefined : await findLoginState(tx, Buffer.from(hex, 'hex'));
      const now = new Date();
      const lockout = state === undefined ? undefined : clearExpiredLock(state, now).state;
      const locked = lockout !== undefined && isLocked(lockout, now);
      const ok = await this.passwords.verify(
        state !== undefined && !locked ? state.passwordHash : undefined,
        input.password,
      );
      if (state === undefined || lockout === undefined || locked) return 'invalid' as const;
      if (!ok) {
        const next = nextFailureState(lockout, now, this.config.auth!.lockout);
        await recordLoginFailure(tx, state.accountId, next.state);
        if (next.locked) {
          await this.audit.record(tx, {
            action: 'portal.login_failed',
            actor: { kind: 'anonymous' },
            objectId: state.accountId,
            after: { reason: 'locked' },
          });
        }
        return 'invalid' as const;
      }
      await recordLoginSuccess(tx, state.accountId);
      const { token, digest } = newSecretToken();
      await insertSession(tx, { accountId: state.accountId, tokenDigest: digest });
      await this.audit.record(tx, {
        action: 'portal.login',
        actor: { kind: 'customer', id: state.customerId },
        objectId: state.accountId,
      });
      return { token };
    });
  }

  async logout(tenantId: string, principal: CustomerPrincipal): Promise<void> {
    await withTenant(tenantId, async (tx) => {
      await revokeSession(tx, principal.sessionId, 'logout');
      await this.audit.record(tx, {
        action: 'portal.logout',
        actor: { kind: 'customer', id: principal.customerId },
        objectId: principal.accountId,
      });
    });
  }

  /** The signed-in customer: masked phone and display name only (no ids). */
  async me(tenantId: string, principal: CustomerPrincipal): Promise<PortalMeResponse> {
    return withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{
        phone_enc: Buffer;
        terms_version: string;
        full_name: string | null;
      }>(sql`
        SELECT a.phone_enc, a.terms_version, cu.full_name
          FROM customer_accounts AS a
          JOIN customers AS cu ON (cu.tenant_id, cu.id) = (a.tenant_id, a.customer_id)
         WHERE a.tenant_id = current_setting('app.tenant_id')::uuid
           AND a.id = ${principal.accountId}::uuid`);
      const row = rows[0];
      if (row === undefined) throw new Error('portal session without an account');
      const bytes = (
        await this.crypto.decrypt(
          tx,
          tenantId,
          accountPhoneBinding(principal.accountId),
          row.phone_enc,
        )
      ).reveal();
      const phone = bytes.toString('utf8');
      bytes.fill(0);
      return {
        account: { phoneMasked: maskPhone(phone), termsVersion: row.terms_version },
        customer: { displayName: row.full_name },
      };
    });
  }
}
