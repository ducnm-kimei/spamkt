// Customer-portal login, logout and me (S11-03b; CLAUDE.md invariants 1, 7, 8). One refusal for
// every failed login (unknown or malformed phone, no credential, wrong password, locked), after the
// same Argon2 work (inside a process-wide slot, outside any transaction; the slot is released
// before the write transaction) and, for every well-formed phone, the same write transaction shape:
// a transaction id is assigned on every path, so every refusal commits with a WAL flush. Failure
// counters and the lockout commit with the refusal (login returns 'invalid', it never throws inside
// the transaction). The phone is never logged or audited.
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
import { ARGON2_SLOTS } from '../../auth/login.service.js';
import { PasswordService } from '../../auth/password.service.js';
import { requirePortalAvailable } from '../portal-gate.js';
import {
  assignTransactionId,
  findLoginState,
  type LoginState,
  lockLoginState,
  recordLoginFailure,
  recordLoginSuccess,
} from './customer-credentials.repository.js';
import { accountPhoneBinding, newSecretToken } from './customer-proof-crypto.js';
import { insertSession, revokeSession } from './customer-session.repository.js';
import type { CustomerPrincipal } from './customer-session.guard.js';

/** Target of the row lock and the UPDATE when there is no account or credential (matches no row). */
const SENTINEL_ACCOUNT_ID = '00000000-0000-0000-0000-000000000000';
const UNCHANGED_SENTINEL = { failedCount: 0, lockedUntil: null, lockoutLevel: 0 } as const;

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

  /**
   * A new session token (to set as the cookie), or 'invalid' for any refusal. Order: an argon2 slot
   * (LoginBusyError / LoginAbortedError when none), a short read transaction (no row lock), the
   * password check outside any transaction (one hash or dummy verification), then a short write
   * transaction that locks the credential row, re-reads hash and lock on the database clock and
   * records the failure or the session.
   */
  async login(
    tenantId: string,
    input: PortalAuthLoginRequest,
    signal?: AbortSignal,
  ): Promise<{ token: string } | 'invalid'> {
    const e164 = normalizePhone(input.phone);
    const release = await ARGON2_SLOTS.acquire(signal);
    let read: LoginState | undefined;
    let verified: boolean;
    try {
      read =
        e164 === undefined
          ? undefined
          : await withTenant(tenantId, async (tx) => {
              await requirePortalAvailable(tx);
              const hex = await this.crypto.blindIndex(tx, tenantId, new Sensitive(e164), 'phone');
              return hex === null ? undefined : findLoginState(tx, Buffer.from(hex, 'hex'));
            });
      const lockedAtRead = read !== undefined && isLocked(read, read.now);
      verified = await this.passwords.verify(
        read !== undefined && !lockedAtRead ? read.passwordHash : undefined,
        input.password,
      );
    } finally {
      release();
    }
    // A malformed phone is already known to the caller: no database work. Every well-formed phone
    // runs the same write transaction (row lock lookup + UPDATE) on every refusal path, aimed at a
    // sentinel id when there is no account or credential, so timing does not reveal an account.
    // A sentinel lock and UPDATE match no row and would leave the transaction without an xid (a
    // read-only commit, no WAL flush): the xid is assigned explicitly first, on every path.
    if (e164 === undefined) return 'invalid';
    const seen = read;
    const lockedAtRead = seen !== undefined && isLocked(seen, seen.now);
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      await assignTransactionId(tx);
      const locked = await lockLoginState(tx, seen?.accountId ?? SENTINEL_ACCOUNT_ID);
      if (seen === undefined || locked === undefined) {
        await recordLoginFailure(tx, SENTINEL_ACCOUNT_ID, UNCHANGED_SENTINEL); // matches no row
        return 'invalid' as const;
      }
      const { state } = clearExpiredLock(locked, locked.now);
      const stillLocked = isLocked(state, locked.now);
      const ok = verified && !lockedAtRead && locked.passwordHash === seen.passwordHash;
      if (!ok || stillLocked) {
        if (!lockedAtRead && !stillLocked) {
          const next = nextFailureState(state, locked.now, this.config.auth!.lockout);
          await recordLoginFailure(tx, locked.accountId, next.state);
          if (next.locked) {
            await this.audit.record(tx, {
              action: 'portal.login_failed',
              actor: { kind: 'anonymous' },
              objectId: locked.accountId,
              after: { reason: 'locked' },
            });
          }
        } else {
          // Locked: same statement shape, the stored counters written back unchanged.
          await recordLoginFailure(tx, locked.accountId, locked);
        }
        return 'invalid' as const;
      }
      await recordLoginSuccess(tx, locked.accountId);
      const { token, digest } = newSecretToken();
      await insertSession(tx, { accountId: locked.accountId, tokenDigest: digest });
      await this.audit.record(tx, {
        action: 'portal.login',
        actor: { kind: 'customer', id: locked.customerId },
        objectId: locked.accountId,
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
