// Tenant login-OTP switch (S1-11f; US-TEN-04, Q-05): the ONLY writer of tenants.settings.loginOtp.
// S1-12's general tenant settings API must call this, not write the key itself, so no activation
// path skips the channel check. Turning OTP on while the runtime channel cannot deliver is refused
// (409 OTP_CHANNEL_UNAVAILABLE) with nothing written, so a tenant can never lock itself out; off is
// always allowed. The key is merged into settings (other keys survive) and, only when its value
// changes, tenant.settings_changed is audited in the same transaction. Nothing else is touched
// (sessions and outstanding challenges stay as they are). The tenant is the actor's own, never an
// input; the caller's tenant.settings permission is checked by the route (PermissionGuard).
import { Inject, Injectable } from '@nestjs/common';
import { type LoginOtpMode, OTP_ERROR_CODES } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { tenants } from '../../db/schema/index.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import type { OtpChannel } from './otp-channel.js';

export const LOGIN_OTP_CHANNEL = Symbol('LOGIN_OTP_CHANNEL');

export interface LoginOtpActor {
  readonly tenantId: string;
  readonly userId: string;
}

@Injectable()
export class LoginOtpSettingsService {
  constructor(
    @Inject(LOGIN_OTP_CHANNEL) private readonly channel: OtpChannel,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  /** Returns whether the stored value changed. */
  async set(actor: LoginOtpActor, mode: LoginOtpMode, context?: AuditContext): Promise<boolean> {
    if (mode === 'on' && !this.channel.available) {
      throw new AppException(409, OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE);
    }
    return withTenant(actor.tenantId, async (tx) => {
      const rows = await tx
        .update(tenants)
        .set({
          settings: sql`jsonb_set(${tenants.settings}, '{loginOtp}', to_jsonb(${mode}::text))`,
        })
        .where(
          sql`${eq(tenants.id, actor.tenantId)} and ${tenants.settings}->>'loginOtp' is distinct from ${mode}`,
        )
        .returning({ id: tenants.id });
      if (rows.length === 0) return false;
      await this.audit.record(tx, {
        action: 'tenant.settings_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: actor.tenantId,
        after: { settingKeys: ['login_otp'] },
        ...(context === undefined ? {} : { context }),
      });
      return true;
    });
  }
}
