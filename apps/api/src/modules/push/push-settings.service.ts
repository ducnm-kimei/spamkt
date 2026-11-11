// S3-14c: own-user settings under tenant RLS; only changed key codes enter the audit.
import { Inject, Injectable } from '@nestjs/common';
import {
  NOTIFICATION_SETTINGS_DEFAULTS,
  notificationSettingsSchema,
  type NotificationSettings,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { type Tx, withTenant } from '../../platform/db/index.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import type { SessionActor } from '../auth/session-management.service.js';

async function read(tx: Tx, userId: string, lock = false): Promise<NotificationSettings> {
  const r =
    await tx.execute(sql`SELECT push_enabled AS "pushEnabled", kinds_disabled AS "kindsDisabled",
    quiet_enabled AS "quietEnabled", to_char(quiet_start, 'HH24:MI') AS "quietStart",
    to_char(quiet_end, 'HH24:MI') AS "quietEnd" FROM user_notification_settings
    WHERE user_id = ${userId} ${lock ? sql`FOR NO KEY UPDATE` : sql``}`);
  return notificationSettingsSchema.parse(r.rows[0] ?? NOTIFICATION_SETTINGS_DEFAULTS);
}

@Injectable()
export class PushSettingsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  get(actor: SessionActor): Promise<NotificationSettings> {
    return withTenant(actor.tenantId, (tx) => read(tx, actor.userId));
  }

  put(
    actor: SessionActor,
    input: NotificationSettings,
    context?: AuditContext,
  ): Promise<NotificationSettings> {
    return withTenant(actor.tenantId, async (tx) => {
      // Serialize even an absent settings row, before its FK/upsert; users is first in lock order.
      await tx.execute(sql`SELECT id FROM users WHERE id = ${actor.userId} FOR NO KEY UPDATE`);
      const current = await read(tx, actor.userId, true);
      const settingKeys: ('push_enabled' | 'kinds_disabled' | 'quiet_hours')[] = [];
      if (input.pushEnabled !== current.pushEnabled) settingKeys.push('push_enabled');
      if (
        input.kindsDisabled.length !== current.kindsDisabled.length ||
        input.kindsDisabled.some((kind) => !current.kindsDisabled.includes(kind))
      ) {
        settingKeys.push('kinds_disabled');
      }
      if (
        input.quietEnabled !== current.quietEnabled ||
        input.quietStart !== current.quietStart ||
        input.quietEnd !== current.quietEnd
      ) {
        settingKeys.push('quiet_hours');
      }
      if (settingKeys.length === 0) return current;
      const kinds = sql`ARRAY[${sql.join(
        input.kindsDisabled.map((kind) => sql`${kind}`),
        sql`, `,
      )}]::text[]`;
      await tx.execute(sql`INSERT INTO user_notification_settings
        (tenant_id, user_id, push_enabled, kinds_disabled, quiet_enabled, quiet_start, quiet_end, quiet_mode)
        VALUES (${actor.tenantId}, ${actor.userId}, ${input.pushEnabled}, ${kinds},
          ${input.quietEnabled}, ${input.quietStart}::time, ${input.quietEnd}::time, 'custom')
        ON CONFLICT (tenant_id, user_id) DO UPDATE SET push_enabled = EXCLUDED.push_enabled,
          kinds_disabled = EXCLUDED.kinds_disabled, quiet_enabled = EXCLUDED.quiet_enabled,
          quiet_start = EXCLUDED.quiet_start, quiet_end = EXCLUDED.quiet_end,
          quiet_mode = 'custom', updated_at = now()
        WHERE user_notification_settings.user_id = ${actor.userId}`);
      await this.audit.record(tx, {
        action: 'notification_settings.changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: actor.userId,
        after: { settingKeys },
        ...(context === undefined ? {} : { context }),
      });
      return read(tx, actor.userId);
    });
  }
}
