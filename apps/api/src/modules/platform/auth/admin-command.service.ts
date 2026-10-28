// Super Admin administration for the container CLI (S1-15h; US-ADM-01: no registration API;
// Q-16 (a); CLAUDE.md invariants 7, 8): create (only once a code of the new TOTP secret is
// confirmed), reset-password and reset-totp (both revoke every live session), each committed in one
// withPlatform transaction with its audit (`by: 'cli'`). Email, name and existence (a plain read)
// are checked before the operator is asked anything. The enrolment URI only reaches `confirm`,
// once; nothing logs, stores or returns it, a password or a code, and no session is issued. A new
// admin's v7 id and bound envelope come from TotpService.sealForNewAdmin; the secret is zeroed.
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
export const ENROLMENT_ATTEMPTS = 3;

export const ADMIN_COMMAND_ERRORS = [
  'ADMIN_EMAIL_INVALID',
  'ADMIN_NAME_INVALID',
  'ADMIN_PASSWORD_REJECTED',
  'ADMIN_EXISTS',
  'ADMIN_NOT_FOUND',
  'ADMIN_TOTP_NOT_CONFIRMED',
] as const;
export type AdminCommandErrorCode = (typeof ADMIN_COMMAND_ERRORS)[number];

export class AdminCommandError extends Error {
  override readonly name = 'AdminCommandError';
  constructor(
    readonly code: AdminCommandErrorCode,
    readonly issues: readonly PasswordPolicyIssue[] = [],
  ) {
    super(code);
  }
}

export type ConfirmEnrolment = (enrolment: {
  readonly uri: string;
  readonly attempt: number;
}) => Promise<string>;
export type AskPassword = () => Promise<string>;

export class AdminCommandService {
  constructor(
    private readonly passwords: PasswordService,
    private readonly totp: TotpService,
    private readonly audit: PlatformAuditWriter,
    private readonly now: () => number = Date.now,
  ) {}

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

  /** A new secret confirmed by the operator (no step consumed yet), then sealed. */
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

  private async locked(tx: Tx, email: string): Promise<string> {
    const id = await lockAdminByEmail(tx, email);
    if (id === undefined) throw new AdminCommandError('ADMIN_NOT_FOUND');
    return id;
  }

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
