import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import * as access from './inventory-access.js';
import { armInventoryAlert } from './inventory-alert.schedule.js';
import { armInventoryReconcile } from './inventory-reconcile.schedule.js';
import { requireInventoryEnabled } from './inventory-scope.js';

const COLUMNS = sql`auto_deduct_enabled AS "autoDeductEnabled",
  to_char(auto_deduct_enabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "autoDeductEnabledAt",
  expiry_alert_days AS "expiryAlertDays", require_second_approver AS "requireSecondApprover", version`;
const DEFAULTS: shared.InventorySettings = {
  autoDeductEnabled: false,
  autoDeductEnabledAt: null,
  expiryAlertDays: 30,
  requireSecondApprover: false,
  version: 0,
};
const conflict = () => new AppException(409, shared.INVENTORY_ERROR_CODES.VERSION_CONFLICT);

@Injectable()
export class InventorySettingsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private run<T>(actor: access.Actor, write: boolean, fn: (tx: Tx) => Promise<T>) {
    return access.inventoryTx(actor, async (tx, p) => {
      if (write) access.requireManageAll(p);
      else access.requireReader(p);
      await requireInventoryEnabled(tx);
      return fn(tx);
    });
  }

  get(actor: access.Actor) {
    return this.run(actor, false, async (tx) => {
      const [row] = await access.rowsOf<shared.InventorySettings>(
        tx,
        sql`SELECT ${COLUMNS} FROM inventory_settings`,
      );
      return shared.inventorySettingsSchema.parse(row ?? DEFAULTS);
    });
  }

  put(actor: access.Actor, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx) => {
      const parsed = shared.inventorySettingsBodySchema.safeParse(raw);
      if (!parsed.success) throw access.badRequest();
      const b = parsed.data;
      if (b.expiryAlertDays < 7 || b.expiryAlertDays > 180)
        throw new AppException(422, shared.INVENTORY_ERROR_CODES.EXPIRY_DAYS_INVALID);
      const [row] = await access.rowsOf<shared.InventorySettings>(
        tx,
        sql`SELECT ${COLUMNS} FROM inventory_settings FOR UPDATE`,
      );
      const current = row ?? DEFAULTS;
      if (current.version !== b.expectedVersion) throw conflict();
      const fields = shared.INVENTORY_SETTINGS_FIELDS.filter(
        (key) => current[key] !== b[key],
      ).sort();
      if (fields.length === 0) return shared.inventorySettingsSchema.parse(current);
      const [saved] = await access.rowsOf<shared.InventorySettings>(
        tx,
        row === undefined
          ? sql`INSERT INTO inventory_settings
            (tenant_id, auto_deduct_enabled, auto_deduct_enabled_at, expiry_alert_days, require_second_approver, updated_by)
          VALUES (current_setting('app.tenant_id')::uuid, ${b.autoDeductEnabled},
            CASE WHEN ${b.autoDeductEnabled} THEN clock_timestamp() END,
            ${b.expiryAlertDays}, ${b.requireSecondApprover}, ${actor.userId}::uuid)
          ON CONFLICT (tenant_id) DO NOTHING RETURNING ${COLUMNS}`
          : sql`UPDATE inventory_settings SET auto_deduct_enabled = ${b.autoDeductEnabled},
            auto_deduct_enabled_at = CASE WHEN ${b.autoDeductEnabled} AND NOT auto_deduct_enabled
              THEN clock_timestamp() ELSE auto_deduct_enabled_at END,
            expiry_alert_days = ${b.expiryAlertDays}, require_second_approver = ${b.requireSecondApprover},
            version = version + 1, updated_by = ${actor.userId}::uuid, updated_at = now()
          WHERE version = ${b.expectedVersion} RETURNING ${COLUMNS}`,
      );
      if (saved === undefined) throw conflict();
      if (row === undefined || fields.includes('expiryAlertDays'))
        await armInventoryAlert(tx, Date.now());
      if (b.autoDeductEnabled && !current.autoDeductEnabled)
        await armInventoryReconcile(tx, Date.now());
      await this.audit.record(tx, {
        action: 'inventory.settings_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: actor.tenantId,
        after: { fields },
        ...(context === undefined ? {} : { context }),
      });
      return shared.inventorySettingsSchema.parse(saved);
    });
  }
}
