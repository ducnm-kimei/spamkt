// Tenant login-OTP switch (S1-11f; US-TEN-04, Q-05): the ONLY writer of tenants.settings.loginOtp.
// S1-12's general tenant settings API must call this, not write the key itself, so no activation
// path skips the channel check. Turning OTP on while the runtime channel cannot deliver is refused
// (409 OTP_CHANNEL_UNAVAILABLE) with nothing written, so a tenant can never lock itself out; off is
// always allowed. The key is merged into settings (other keys survive) and, only when its value
// changes, tenant.settings_changed is audited in the same transaction. Nothing else is touched
// (sessions and outstanding challenges stay as they are). The tenant is the actor's own, never an
// input; the caller's tenant.settings permission is checked by the route (PermissionGuard).
import { Inject, Injectable } from '@nestjs/common';
import { effectiveLoginOtpMode, type LoginOtpMode, OTP_ERROR_CODES } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { tenants } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { OTP_CHANNEL, type OtpChannel } from './otp-channel.js';

export interface LoginOtpActor {
  readonly tenantId: string;
  readonly userId: string;
}

@Injectable()
export class LoginOtpSettingsService {
  constructor(
    @Inject(OTP_CHANNEL) private readonly channel: OtpChannel,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  /** Returns whether the stored value changed. An absent key counts as 'off'. */
  async set(actor: LoginOtpActor, mode: LoginOtpMode, context?: AuditContext): Promise<boolean> {
    return withTenant(actor.tenantId, async (tx) => {
      const { changed, from } = await this.applyIn(tx, actor.tenantId, mode);
      if (!changed) return false;
      await this.audit.record(tx, {
        action: 'tenant.settings_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: actor.tenantId,
        after: { settingKeys: ['login_otp'], login_otp_from: from, login_otp_to: mode },
        ...(context === undefined ? {} : { context }),
      });
      return true;
    });
  }

  /**
   * The transaction-aware core, also used by the general tenant settings update (S1-12b) so that
   * request's other changes and its single audit row share this transaction: a refusal throws and
   * the caller's transaction rolls everything back. Writes the key but does not audit; the caller
   * audits when `changed`. The row lock is FOR NO KEY UPDATE (erd.md forbids FOR UPDATE on tenants).
   */
  async applyIn(
    tx: Tx,
    tenantId: string,
    mode: LoginOtpMode,
    locked?: { settings: unknown },
  ): Promise<{ changed: boolean; from: LoginOtpMode }> {
    let settings: unknown;
    if (locked !== undefined) settings = locked.settings;
    else {
      const [row] = await tx
        .select({ settings: tenants.settings })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .for('no key update');
      if (row === undefined) return { changed: false, from: 'off' };
      settings = row.settings;
    }
    // Fail closed: an invalid stored value is effectively 'on', so the decision uses that, not the raw string.
    const from = effectiveLoginOtpMode(settings);
    const raw = (settings as Record<string, unknown> | null | undefined)?.loginOtp;
    if (from === mode) {
      // Repair silently (no audit row: the effective mode did not change) when the stored value is
      // garbage that merely behaves as 'on'. An absent key already means 'off'.
      if (mode === 'on' && raw !== 'on') await this.write(tx, tenantId, mode);
      return { changed: false, from };
    }
    // Only a real off -> on transition needs a channel that can deliver.
    if (mode === 'on' && !this.channel.available) {
      throw new AppException(409, OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE);
    }
    await this.write(tx, tenantId, mode);
    return { changed: true, from };
  }

  private async write(tx: Tx, tenantId: string, mode: LoginOtpMode): Promise<void> {
    await tx
      .update(tenants)
      .set({
        settings: sql`jsonb_set(coalesce(${tenants.settings}, '{}'::jsonb), '{loginOtp}', to_jsonb(${mode}::text))`,
      })
      .where(eq(tenants.id, tenantId));
  }
}
