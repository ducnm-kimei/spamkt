// S8-12c; erd.md decision 63. Commit the next hour before catching up missed completions.
import { createLogger, LOG, type AppLogger } from '@spamkt/logger';
import { campaignTickSlot, campaignTickSlotStart, nextCampaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { autoDeductWithRetry } from './auto-deduct.repository.js';
import { enqueueInventoryReconcile } from './inventory-reconcile.schedule.js';
import { inventoryEnabled } from './inventory-scope.js';

export function createInventoryReconcileHandlers(
  deps: { now?: () => number; logger?: AppLogger } = {},
): JobHandlers {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? createLogger('warn');
  const runner: JobRunner = {
    async run(data, job) {
      const slot = String(data.slot);
      const start = campaignTickSlotStart(slot);
      const at = now();
      if (at < start) return job.delay(start - at);

      const armed = await job.inTenant(async (tx) => {
        const enabled = await tx.execute(
          sql`SELECT 1 FROM inventory_settings WHERE auto_deduct_enabled`,
        );
        if (enabled.rows.length === 0) return false;
        const current = campaignTickSlot(now());
        const effective = current > slot ? current : slot;
        await enqueueInventoryReconcile(tx, nextCampaignTickSlot(effective));
        return true;
      });
      if (!armed) return;

      // The re-arm is committed before the plan lookup or candidate query can fail.
      const candidates = await job.inTenant(async (tx) => {
        if (!(await inventoryEnabled(tx))) return null;
        const { rows } = await tx.execute<{ appointment_id: string }>(sql`
          SELECT h.appointment_id::text FROM appointment_status_history h
          JOIN inventory_settings s ON s.auto_deduct_enabled
          WHERE h.to_status = 'completed' AND h.created_at >= s.auto_deduct_enabled_at
            AND h.created_at >= ${new Date(now() - 48 * 3_600_000)}
            AND NOT EXISTS (SELECT 1 FROM stock_auto_deduction_claims c
              WHERE c.appointment_id = h.appointment_id)
          ORDER BY h.created_at, h.appointment_id LIMIT 200`);
        return rows;
      });
      if (candidates === null) return;
      for (const candidate of candidates) {
        try {
          // The claim prefilter only bounds the scan; the core claims again in its own transaction.
          await autoDeductWithRetry((fn) => job.inTenant(fn), candidate.appointment_id, now);
        } catch {
          logger.warn(LOG.requestFailed, {
            code: 'INVENTORY_RECONCILE_FAILED',
            count: 1,
            tenantId: job.tenantId,
            requestId: job.jobId,
          });
        }
      }
    },
  };
  return { 'inventory.reconcile': { 1: runner } };
}

export const INVENTORY_RECONCILE_HANDLERS: JobHandlers = createInventoryReconcileHandlers();
