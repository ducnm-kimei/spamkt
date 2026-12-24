// Customer-portal login, logout and me (S11-03b; CLAUDE.md invariants 1, 7, 8). One refusal for
// every failed login (unknown or malformed phone, no credential, wrong password, locked), after the
// same Argon2 work (inside a process-wide slot, outside any transaction; the slot is released
// before the write transaction) and, for every well-formed phone, the same write transaction shape:
// a transaction id is assigned on every path, so every refusal commits with a WAL flush. Failure
// counters and the lockout commit with the refusal (login returns 'invalid', it never throws inside
// the transaction). The phone is never logged or audited.
import type { KeyObject } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  maskPhone,
  maskPhonesInText,
  normalizePhone,
  PORTAL_AUTH_ERROR_CODES,
  type PortalAuthChangePasswordRequest,
  type PortalAuthLoginRequest,
  type PortalAuthRegisterRequest,
  type PortalAuthResetRequest,
  type PortalAuthStartRequest,
  type PortalAuthStartResponse,
  type PortalAuthVerifyRequest,
  type PortalMeResponse,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { type ApiConfig, API_CONFIG } from '../../../platform/config/config.module.js';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { clearExpiredLock, isLocked, nextFailureState } from '../../auth/credentials.repository.js';
import { ARGON2_SLOTS } from '../../auth/login.service.js';
import { PasswordService } from '../../auth/password.service.js';
import { requirePortalAvailable } from '../portal-gate.js';
import { findSettings } from '../portal-settings.repository.js';
import {
  accountExistsForPhone,
  assignTransactionId,
  findLoginState,
  insertAccountWithCredential,
  type LoginState,
  lockLoginState,
  recordLoginFailure,
  recordLoginSuccess,
  resetPassword,
} from './customer-credentials.repository.js';
import {
  PORTAL_AUTH_START_DISPATCHER,
  type PortalAuthStartDispatcher,
} from './auth-start-dispatcher.js';
import {
  accountPhoneBinding,
  codePhoneBinding,
  digestSecretToken,
  newSecretToken,
} from './customer-proof-crypto.js';
import {
  lockRegisterIdentity,
  type RegisterProof,
  resolveRegisterLink,
} from './customer-register-link.js';
import {
  consumeRegisterTicket,
  consumeResetTicket,
  peekResetTicket,
  peekTicket,
  readRegisterProof,
  refuseWithoutCandidates,
  registerTicketSuperseded,
  verifyCode,
} from './customer-proof.repository.js';
import { PortalAuthLimiter, PortalAuthLimiterError } from './portal-auth-limiter.js';
import {
  insertSession,
  resolveSessionById,
  revokeSession,
  revokeSessions,
} from './customer-session.repository.js';
import type { CustomerPrincipal } from './customer-session.guard.js';

/** Target of the row lock and the UPDATE when there is no account or credential (matches no row). */
const SENTINEL_ACCOUNT_ID = '00000000-0000-0000-0000-000000000000';
const UNCHANGED_SENTINEL = { failedCount: 0, lockedUntil: null, lockoutLevel: 0 } as const;

/** Provider token of the HMAC key of proof-code digests (customerProofKey of the auth secret). */
export const PORTAL_PROOF_KEY = Symbol('PORTAL_PROOF_KEY');

export type VerifyOutcome =
  | { ok: true; ticket: string; purpose: 'register' | 'reset'; expiresAt: string }
  | { ok: false; retryAfter: number };

export type RegisterOutcome =
  | { kind: 'registered'; token: string }
  | { kind: 'limited'; retryAfter: number }
  | { kind: 'conflict' }
  | { kind: 'exists' }
  | { kind: 'terms' };

export type ChangePasswordOutcome =
  { kind: 'ok' } | { kind: 'invalid' } | { kind: 'limited'; retryAfter: number };

@Injectable()
export class CustomerAuthService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(PortalAuthLimiter) private readonly limiter: PortalAuthLimiter,
    @Inject(PORTAL_AUTH_START_DISPATCHER) private readonly dispatcher: PortalAuthStartDispatcher,
    @Inject(PORTAL_PROOF_KEY) private readonly proofKey: KeyObject,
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

  /**
   * A signed-in customer changes the password: the current one is the proof and a wrong one counts
   * toward the same lockout as login. Same shape as login: argon2 slot, a short read transaction,
   * verify and hash outside any transaction, then one write transaction that re-checks the session
   * and the hash read, stores the new hash and revokes every OTHER session (this one stays).
   */
  async changePassword(
    principal: CustomerPrincipal,
    ip: string | undefined,
    input: PortalAuthChangePasswordRequest,
    signal?: AbortSignal,
  ): Promise<ChangePasswordOutcome> {
    const { tenantId } = principal;
    if (!ip) throw new PortalAuthLimiterError();
    const admitted = await this.limiter.admit(tenantId, 'change', { kind: 'ip', ip });
    if (!admitted.ok) return { kind: 'limited', retryAfter: admitted.retryAfter };
    const release = await ARGON2_SLOTS.acquire(signal);
    let seen: LoginState | undefined;
    let verified: boolean;
    let hash: string | undefined;
    try {
      seen = await withTenant(tenantId, (tx) => lockLoginState(tx, principal.accountId));
      const lockedAtRead = seen !== undefined && isLocked(seen, seen.now);
      verified = await this.passwords.verify(
        seen !== undefined && !lockedAtRead ? seen.passwordHash : undefined,
        input.currentPassword,
      );
      if (verified) hash = await this.passwords.hash(input.newPassword);
    } finally {
      release();
    }
    const lockedAtRead = seen !== undefined && isLocked(seen, seen.now);
    return withTenant(tenantId, async (tx): Promise<ChangePasswordOutcome> => {
      await requirePortalAvailable(tx);
      await assignTransactionId(tx);
      if ((await resolveSessionById(tx, principal.sessionId)) === undefined)
        throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
      const locked = await lockLoginState(tx, principal.accountId);
      if (seen === undefined || locked === undefined) return { kind: 'invalid' };
      const { state } = clearExpiredLock(locked, locked.now);
      const stillLocked = isLocked(state, locked.now);
      const ok =
        verified &&
        hash !== undefined &&
        !lockedAtRead &&
        locked.passwordHash === seen.passwordHash;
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
          await recordLoginFailure(tx, locked.accountId, locked);
        }
        return { kind: 'invalid' };
      }
      if (!(await resetPassword(tx, principal.accountId, hash!))) return { kind: 'invalid' };
      const actor = { kind: 'customer', id: principal.customerId } as const;
      await revokeSessions(tx, {
        where: { accountId: principal.accountId, exceptSessionId: principal.sessionId },
        reason: 'password_reset',
        actor,
      });
      await this.audit.record(tx, {
        action: 'portal.password_changed',
        actor,
        objectId: principal.accountId,
      });
      return { kind: 'ok' };
    });
  }

  /**
   * The neutral answer of auth/start: always 'accepted' once the request is well formed, the portal
   * is available and the limiter answered. All three limits are always evaluated; the dispatcher
   * runs only when none refused and is never awaited, so neither the body nor the timing tells
   * whether an account exists or a limit was hit. Sends nothing itself and never calls Zalo.
   */
  async start(
    tenantId: string,
    ip: string | undefined,
    input: PortalAuthStartRequest,
  ): Promise<PortalAuthStartResponse> {
    const e164 = normalizePhone(input.phone);
    if (e164 === undefined) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    await this.gate(tenantId);
    if (!ip) throw new PortalAuthLimiterError();
    const admitted = await Promise.all([
      this.limiter.admit(tenantId, 'start', {
        kind: 'phone',
        phoneE164: e164,
        purpose: input.purpose,
      }),
      this.limiter.admit(tenantId, 'start', { kind: 'ip', ip }),
      this.limiter.admit(tenantId, 'start', { kind: 'tenant' }),
    ]);
    if (admitted.every((a) => a.ok)) {
      try {
        this.dispatcher.dispatch({
          tenantId,
          phone: new Sensitive(e164),
          purpose: input.purpose,
        });
      } catch {
        // The answer must not depend on the dispatcher.
      }
    }
    return { status: 'accepted' };
  }

  /**
   * Exchanges a proof code for a one-time ticket. Limits: per IP, then per phone. A refused limit
   * returns its retryAfter. A wrong code of any kind is one PORTAL_PROOF_INVALID, thrown after the
   * transaction committed so the failure counters persist.
   */
  async verify(
    tenantId: string,
    ip: string | undefined,
    input: PortalAuthVerifyRequest,
  ): Promise<VerifyOutcome> {
    const e164 = normalizePhone(input.phone);
    if (e164 === undefined) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    await this.gate(tenantId);
    if (!ip) throw new PortalAuthLimiterError();
    const byIp = await this.limiter.admit(tenantId, 'verify', { kind: 'ip', ip });
    if (!byIp.ok) return { ok: false, retryAfter: byIp.retryAfter };
    const byPhone = await this.limiter.admit(tenantId, 'verify', {
      kind: 'phone',
      phoneE164: e164,
      purpose: input.purpose,
    });
    if (!byPhone.ok) return { ok: false, retryAfter: byPhone.retryAfter };
    const proved = await withTenant(tenantId, async (tx) => {
      const hex = await this.crypto.blindIndex(tx, tenantId, new Sensitive(e164), 'phone');
      if (hex === null) {
        // No phone index yet: no code can exist. Still the write shape of every other refusal.
        await refuseWithoutCandidates(tx);
        return undefined;
      }
      return verifyCode(tx, {
        tenantId,
        phoneBidx: Buffer.from(hex, 'hex'),
        purpose: input.purpose,
        code: input.code,
        key: this.proofKey,
        audit: this.audit,
      });
    });
    if (proved === undefined)
      throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
    return {
      ok: true,
      ticket: proved.ticket,
      purpose: input.purpose,
      expiresAt: proved.expiresAt.toISOString(),
    };
  }

  /**
   * Sets a new password with a `reset` ticket: one transaction consumes the ticket, stores the hash
   * (clearing every lock) and revokes every session of the account. The hash is computed first,
   * outside any transaction, only for a ticket that still looks usable (an unusable one is a 400 first). A refused
   * limit returns its retryAfter. No session is issued: the customer logs in again.
   */
  async reset(
    tenantId: string,
    ip: string | undefined,
    input: PortalAuthResetRequest,
    signal?: AbortSignal,
  ): Promise<{ retryAfter: number } | undefined> {
    await this.gate(tenantId);
    if (!ip) throw new PortalAuthLimiterError();
    // Sequential: a request refused by the IP limit never consumes the tenant counter.
    const byIp = await this.limiter.admit(tenantId, 'reset', { kind: 'ip', ip });
    if (!byIp.ok) return { retryAfter: byIp.retryAfter };
    // Junk tickets are refused here, before the tenant counter and the argon2 slot, so they cannot
    // drain the tenant limit for real customers. The ticket is a 256-bit secret: the early check
    // leaks nothing guessable.
    const digest = digestSecretToken(input.ticket);
    const usable = await withTenant(tenantId, (tx) => peekResetTicket(tx, digest));
    if (!usable) throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
    const byTenant = await this.limiter.admit(tenantId, 'reset', { kind: 'tenant' });
    if (!byTenant.ok) return { retryAfter: byTenant.retryAfter };
    // The argon2 hash runs under a shared slot (never inside a transaction), like every hash path.
    const release = await ARGON2_SLOTS.acquire(signal);
    let hash: string;
    try {
      hash = await this.passwords.hash(input.password);
    } finally {
      release();
    }
    await withTenant(tenantId, async (tx) => {
      const proved = await consumeResetTicket(tx, digest);
      if (proved === undefined)
        throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
      if (!(await resetPassword(tx, proved.accountId, hash)))
        throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
      const { rows } = await tx.execute<{ customer_id: string }>(sql`
        SELECT customer_id FROM customer_accounts
         WHERE tenant_id = current_setting('app.tenant_id')::uuid
           AND id = ${proved.accountId}::uuid`);
      const customerId = rows[0]?.customer_id;
      if (customerId === undefined)
        throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
      const actor = { kind: 'customer', id: customerId } as const;
      await revokeSessions(tx, {
        where: { accountId: proved.accountId },
        reason: 'password_reset',
        actor,
      });
      await this.audit.record(tx, {
        action: 'portal.password_reset',
        actor,
        objectId: proved.accountId,
      });
    });
    return undefined;
  }

  /**
   * Registers a customer with a `register` ticket: one transaction links or creates the customer
   * profile, stores the account and credential, consumes the ticket and opens a session. The hash is
   * computed first, outside any transaction, only for a ticket that still looks usable. A conflict
   * between identities is recorded and answered as `conflict` (committed, the ticket stays usable);
   * any other refusal writes nothing. The ticket is not row-locked: the guarded consume decides
   * between two concurrent registers, and the phone lock serialises same-phone ones.
   */
  async register(
    tenantId: string,
    ip: string | undefined,
    input: PortalAuthRegisterRequest,
    signal?: AbortSignal,
  ): Promise<RegisterOutcome> {
    await this.gate(tenantId);
    if (!ip) throw new PortalAuthLimiterError();
    const byIp = await this.limiter.admit(tenantId, 'register', { kind: 'ip', ip });
    if (!byIp.ok) return { kind: 'limited', retryAfter: byIp.retryAfter };
    const digest = digestSecretToken(input.ticket);
    const usable = await withTenant(tenantId, (tx) => peekTicket(tx, digest, 'register'));
    if (!usable) throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
    const byTenant = await this.limiter.admit(tenantId, 'register', { kind: 'tenant' });
    if (!byTenant.ok) return { kind: 'limited', retryAfter: byTenant.retryAfter };
    const release = await ARGON2_SLOTS.acquire(signal);
    let hash: string;
    try {
      hash = await this.passwords.hash(input.password);
    } finally {
      release();
    }
    return withTenant(tenantId, async (tx): Promise<RegisterOutcome> => {
      await requirePortalAvailable(tx);
      const settings = await findSettings(tx, false);
      const termsVersion = settings?.termsVersion ?? null;
      if (termsVersion === null || termsVersion !== input.termsVersion) return { kind: 'terms' };
      const row = await readRegisterProof(tx, digest);
      if (row === undefined) {
        if (await registerTicketSuperseded(tx, digest)) return { kind: 'exists' };
        throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
      }
      const bytes = (
        await this.crypto.decrypt(tx, tenantId, codePhoneBinding(row.codeId), row.phoneEnc)
      ).reveal();
      const e164 = bytes.toString('utf8');
      bytes.fill(0);
      const proof: RegisterProof = {
        source: row.source,
        senderChannelAccountId: row.senderChannelAccountId,
        lookupUid: row.lookupUid,
        lookupGlobalId: row.lookupGlobalId,
        counterCustomerId: row.customerId,
        phoneBidx: row.phoneBidx,
        phoneE164: new Sensitive(e164),
      };
      await lockRegisterIdentity(tx, proof);
      if (await accountExistsForPhone(tx, row.phoneBidx)) return { kind: 'exists' };
      const link = await resolveRegisterLink(tx, proof, input.fullName.trim());
      if (link.kind === 'conflict') {
        await this.audit.record(tx, {
          action: 'portal.register_conflict',
          actor: { kind: 'anonymous' },
          objectId: row.codeId,
          after: { reason: link.reason, source: row.source },
        });
        return { kind: 'conflict' };
      }
      const accountId = uuidv7();
      const enc = await this.crypto.encrypt(
        tx,
        tenantId,
        accountPhoneBinding(accountId),
        new Sensitive(Buffer.from(e164)),
      );
      await insertAccountWithCredential(tx, {
        accountId,
        customerId: link.customerId,
        phoneEnc: enc,
        phoneBidx: row.phoneBidx,
        termsVersion,
        passwordHash: hash,
      });
      if (!(await consumeRegisterTicket(tx, digest)))
        throw new AppException(400, PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID);
      const { token, digest: tokenDigest } = newSecretToken();
      await insertSession(tx, { accountId, tokenDigest });
      await this.audit.record(tx, {
        action: 'portal.registered',
        actor: { kind: 'customer', id: link.customerId },
        objectId: accountId,
        after: {
          via: link.via,
          source: row.source,
          phoneAdded: link.phoneAdded,
          uidAdded: link.uidAdded,
          globalIdAdded: link.globalIdAdded,
        },
      });
      return { kind: 'registered', token };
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
        SELECT a.phone_enc, a.terms_version, coalesce(cu.full_name, cu.display_name) AS full_name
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
        customer: {
          displayName: row.full_name === null ? null : maskPhonesInText(row.full_name),
        },
      };
    });
  }
}
