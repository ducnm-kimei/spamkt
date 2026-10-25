// Super Admin account administration for the container CLI (S1-15h; US-ADM-01: "the first Super
// Admin is created by a CLI command in the container, there is no registration API"; Q-16 (a);
// CLAUDE.md invariants 7 and 8). Three operations, each committing in one withPlatform
// transaction with its platform audit (`by: 'cli'`):
//   create          a new active admin, only once a code of its freshly generated TOTP secret is
//                   confirmed (TOTP is mandatory: no account without it);
//   reset-password  a new password; every live session is revoked;
//   reset-totp      a new confirmed TOTP secret; every live session is revoked.
// Inputs are checked before the operator is asked anything: email, name, and whether the account
// exists (a plain read), then the password, then the enrolment. Enrolment material (the otpauth
// URI) exists only inside create / reset-totp and is handed to the operator's `confirm` callback
// once; nothing here logs, stores or returns it, the password or a code. No session or token is
// ever issued here. A new admin's UUID v7 id and its secret's envelope bound to it come from one
// call (TotpService.sealForNewAdmin, S1-15g). Hashing and the operator's answers happen outside
// any transaction; the TOTP secret buffer is zeroed after use.
import { normalizeEmail, passwordPolicyIssues, type PasswordPolicyIssue } from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { platformAdmins } from '../../../db/schema/index.js';
import { type Tx, withPlatform } from '../../../platform/db/index.js';
import type { PasswordService } from '../../auth/password.service.js';
import type { PlatformAuditWriter } from '../audit/platform-audit-writer.js';
import {
  insertAdmin,
  lockAdminByEmail,
  replaceAdminPassword,
  replaceAdminTotp,
} from './admins.repository.js';
import { revokeAdminSessions, type PlatformSessionRevokeReason } from './sessions.repository.js';
import type { TotpService } from './totp.service.js';

export const ADMIN_NAME_MAX = 120;
/** Codes the operator may type for one enrolment before it is abandoned. */
export const ENROLMENT_ATTEMPTS = 3;

const MESSAGES = {
  ADMIN_EMAIL_INVALID: 'the email address is not valid',
  ADMIN_NAME_INVALID: `the full name must be 1 to ${ADMIN_NAME_MAX} characters`,
  ADMIN_PASSWORD_REJECTED: 'the password does not meet the password policy',
  ADMIN_EXISTS: 'a Super Admin with this email already exists',
  ADMIN_NOT_FOUND: 'no Super Admin has this email',
  ADMIN_TOTP_NOT_CONFIRMED: 'no valid authenticator code was entered; nothing was changed',
} as const;
export type AdminCommandErrorCode = keyof typeof MESSAGES;

/** A refused operation: a stable code and a fixed message, never an input value. */
export class AdminCommandError extends Error {
  override readonly name = 'AdminCommandError';
  constructor(
    readonly code: AdminCommandErrorCode,
    readonly issues: readonly PasswordPolicyIssue[] = [],
  ) {
    super(MESSAGES[code]);
  }
}

/** Shows the enrolment URI to the operator (once) and returns the code they typed. */
export type ConfirmEnrolment = (enrolment: {
  readonly uri: string;
  readonly attempt: number;
}) => Promise<string>;
/** Asks the operator for the new password (hidden input or protected stdin). */
export type AskPassword = () => Promise<string>;

export class AdminCommandService {
  constructor(
    private readonly passwords: PasswordService,
    private readonly totp: TotpService,
    private readonly audit: PlatformAuditWriter,
    private readonly now: () => number = Date.now,
  ) {}

  /** Creates an active admin once its TOTP is confirmed; returns its id. */
  async create(
    input: { readonly email: string; readonly fullName: string },
    ask: { readonly password: AskPassword; readonly confirm: ConfirmEnrolment },
  ): Promise<string> {
    const email = emailOf(input.email);
    const fullName = input.fullName.trim();
    if (fullName === '' || [...fullName].length > ADMIN_NAME_MAX) {
      throw new AdminCommandError('ADMIN_NAME_INVALID');
    }
    if ((await this.idOf(email)) !== undefined) throw new AdminCommandError('ADMIN_EXISTS');
    const passwordHash = await this.hash(await ask.password(), email);
    // The id comes with its envelope (sealForNewAdmin): the only way an admin id is chosen.
    const { sealed, step } = await this.enrol(email, ask.confirm, (secret) =>
      this.totp.sealForNewAdmin(secret),
    );
    const { id, totpSecretEnc } = sealed;
    await withPlatform(async (tx) => {
      const inserted = await insertAdmin(tx, {
        id,
        email,
        fullName,
        passwordHash,
        totpSecretEnc,
        confirmedStep: step,
      });
      if (inserted === undefined) throw new AdminCommandError('ADMIN_EXISTS'); // created meanwhile
      await this.audit.record(tx, {
        action: 'platform.admin.created',
        adminId: id,
        after: { by: 'cli' },
      });
    });
    return id;
  }

  /** Replaces the password (lockout cleared) and revokes every live session. */
  async resetPassword(input: { readonly email: string }, password: AskPassword) {
    const email = emailOf(input.email);
    if ((await this.idOf(email)) === undefined) throw new AdminCommandError('ADMIN_NOT_FOUND');
    const passwordHash = await this.hash(await password(), email);
    return withPlatform(async (tx) => {
      const id = await this.locked(tx, email);
      await replaceAdminPassword(tx, id, passwordHash);
      const revoked = await this.revoke(tx, id, 'password_changed');
      await this.audit.record(tx, {
        action: 'platform.admin.password_reset',
        adminId: id,
        after: { by: 'cli', revokedSessions: revoked },
      });
      return { adminId: id, revokedSessions: revoked };
    });
  }

  /** Replaces the TOTP secret once a code of the new one is confirmed; revokes every session. */
  async resetTotp(input: { readonly email: string }, confirm: ConfirmEnrolment) {
    const email = emailOf(input.email);
    const id = await this.idOf(email);
    if (id === undefined) throw new AdminCommandError('ADMIN_NOT_FOUND');
    const { sealed: totpSecretEnc, step } = await this.enrol(email, confirm, (secret) =>
      this.totp.encryptSecret(id, secret),
    );
    return withPlatform(async (tx) => {
      if ((await this.locked(tx, email)) !== id) throw new AdminCommandError('ADMIN_NOT_FOUND');
      await replaceAdminTotp(tx, id, totpSecretEnc, step);
      const revoked = await this.revoke(tx, id, 'totp_reset');
      await this.audit.record(tx, {
        action: 'platform.admin.totp_reset',
        adminId: id,
        after: { by: 'cli', revokedSessions: revoked },
      });
      return { adminId: id, revokedSessions: revoked };
    });
  }

  /** The id of the admin with this email, any status, or undefined: a plain read, no lock. */
  private async idOf(email: string): Promise<string | undefined> {
    const [row] = await withPlatform((tx) =>
      tx
        .select({ id: platformAdmins.id })
        .from(platformAdmins)
        .where(eq(platformAdmins.email, email)),
    );
    return row?.id;
  }

  private async hash(password: string, email: string): Promise<string> {
    const issues = passwordPolicyIssues(password, { email });
    if (issues.length > 0) throw new AdminCommandError('ADMIN_PASSWORD_REJECTED', issues);
    return this.passwords.hash(password);
  }

  /** A new secret, confirmed by the operator, then sealed by `seal`; the step its code used (a
   * new secret: no step consumed yet). */
  private async enrol<T>(
    email: string,
    confirm: ConfirmEnrolment,
    seal: (secret: Buffer) => Promise<T>,
  ): Promise<{ sealed: T; step: number }> {
    const secret = this.totp.generateSecret();
    try {
      const uri = this.totp.enrollmentUri(secret, email);
      for (let attempt = 1; attempt <= ENROLMENT_ATTEMPTS; attempt++) {
        const step = this.totp.verify(secret, await confirm({ uri, attempt }), null, this.now());
        if (step !== undefined) return { sealed: await seal(secret), step };
      }
      throw new AdminCommandError('ADMIN_TOTP_NOT_CONFIRMED');
    } finally {
      secret.fill(0);
    }
  }

  /** The admin's id under its row lock (first in the lock order); ADMIN_NOT_FOUND otherwise. */
  private async locked(tx: Tx, email: string): Promise<string> {
    const id = await lockAdminByEmail(tx, email);
    if (id === undefined) throw new AdminCommandError('ADMIN_NOT_FOUND');
    return id;
  }

  /** Revokes the admin's live sessions with one audit each; returns how many. */
  private async revoke(tx: Tx, adminId: string, reason: PlatformSessionRevokeReason) {
    const sessions = await revokeAdminSessions(tx, adminId, reason);
    for (const sessionId of sessions) {
      await this.audit.record(tx, {
        action: 'platform.auth.session_revoked',
        adminId,
        after: { sessionId, reason, by: 'cli' },
      });
    }
    return sessions.length;
  }
}

function emailOf(input: string): string {
  const email = normalizeEmail(input);
  if (email === undefined) throw new AdminCommandError('ADMIN_EMAIL_INVALID');
  return email;
}
