// S13-01c: takes a package session for a completed appointment (appointment.completed v1), and an
// hourly catch-up of completions of the last 48 h that the event missed. Both run in a tenant
// transaction and reuse the idempotent core `applyAutoUsage`; the audit entry is written in the
// same transaction as the usage row. Payloads and audit carry ids and a flag only. Nothing logged
// with customer data.
import { createLogger, LOG, type AppLogger } from '@spamkt/logger';
import { campaignTickSlot, campaignTickSlotStart, nextCampaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import type { EventSubscription } from '../../../platform/outbox/subscriber.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../../platform/queue/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import {
  applyAutoUsage,
  type AutoUsageResult,
  packageMatchSql,
} from './customer-package-ledger.repository.js';

const audit = new AuditWriter();
const RECONCILE_WINDOW_MS = 48 * 3_600_000;
const RECONCILE_BATCH = 200;

/** Auto-use of one completed appointment; the system audit entry only when a session was taken. */
export async function autoUseAndAudit(tx: Tx, appointmentId: string): Promise<AutoUsageResult> {
  const result = await applyAutoUsage(tx, appointmentId);
  if (result.status !== 'used') return result;
  await audit.record(tx, {
    action: 'customer.package_auto_used',
    actor: { kind: 'system' },
    objectId: result.packageId,
    after: {
      appointmentId,
      customerId: result.customerId,
      itemId: result.itemId,
      usageId: result.usageId,
      completed: result.completed,
    },
  });
  return result;
}

/** Some active package that has not expired (Asia/Ho_Chi_Minh): a reason to keep the catch-up on. */
export async function hasLivePackages(tx: Tx): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 AS one FROM customer_packages
    WHERE status = 'active'
      AND (expires_on IS NULL
        OR expires_on >= (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
    LIMIT 1`);
  return rows.length > 0;
}

export const packageReconcileJobId = (tenantId: string, slot: string) =>
  uuidv5(`${tenantId.toLowerCase()}/customer-package-reconcile/${slot}`, uuidv5.URL);

export async function enqueuePackageReconcile(tx: Tx, slot: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT current_setting('app.tenant_id') AS id`,
  );
  const tenantId = rows[0]!.id;
  await enqueue(
    tx,
    { tenantId, type: 'customer_package.reconcile', version: 1, data: { slot } },
    undefined,
    { jobId: packageReconcileJobId(tenantId, slot) },
  );
}

/** The current and the next hour: a job already processed in this hour cannot be reused. */
export async function armPackageReconcile(tx: Tx, at: number = Date.now()): Promise<void> {
  const slot = campaignTickSlot(at);
  await enqueuePackageReconcile(tx, slot);
  await enqueuePackageReconcile(tx, nextCampaignTickSlot(slot));
}

const schema = z.strictObject({
  appointmentId: z.uuid(),
  customerId: z.uuid(),
  serviceId: z.uuid(),
  branchId: z.uuid(),
});

export const customerPackageAutoUseSubscription: EventSubscription<z.infer<typeof schema>> = {
  type: 'appointment.completed',
  version: 1,
  schema,
  handle: async ({ tenantId, data }) => {
    await withTenant(tenantId, async (tx) => {
      await autoUseAndAudit(tx, data.appointmentId);
      if (await hasLivePackages(tx)) await armPackageReconcile(tx);
    });
  },
};

export function createPackageReconcileHandlers(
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

      // The re-arm is committed before the candidate query can fail.
      const armed = await job.inTenant(async (tx) => {
        if (!(await hasLivePackages(tx))) return false;
        const current = campaignTickSlot(now());
        await enqueuePackageReconcile(tx, nextCampaignTickSlot(current > slot ? current : slot));
        return true;
      });
      if (!armed) return;

      const candidates = await job.inTenant(async (tx) => {
        const match = packageMatchSql({
          customerId: sql`coalesce(cu.merged_into_id, cu.id)`,
          serviceId: sql`a.service_id`,
          branchId: sql`a.branch_id`,
          completedAt: sql`done.at`,
        });
        const { rows } = await tx.execute<{ appointmentId: string }>(sql`
          SELECT a.id::text AS "appointmentId"
            FROM appointments a
            JOIN customers cu ON cu.tenant_id = a.tenant_id AND cu.id = a.customer_id
            CROSS JOIN LATERAL (SELECT min(h.created_at) AS at FROM appointment_status_history h
              WHERE h.appointment_id = a.id AND h.to_status = 'completed') done
           WHERE a.status = 'completed'
             AND done.at >= ${new Date(now() - RECONCILE_WINDOW_MS)}
             AND NOT EXISTS (SELECT 1 FROM customer_package_usages x
               WHERE x.appointment_id = a.id AND x.kind = 'auto')
             AND EXISTS (SELECT 1 ${match})
           ORDER BY done.at, a.id LIMIT ${RECONCILE_BATCH}`);
        return rows;
      });
      for (const candidate of candidates) {
        try {
          // The prefilter only bounds the scan; the core decides again under its locks.
          await job.inTenant((tx) => autoUseAndAudit(tx, candidate.appointmentId));
        } catch {
          logger.warn(LOG.requestFailed, {
            code: 'PACKAGE_RECONCILE_FAILED',
            count: 1,
            tenantId: job.tenantId,
            requestId: job.jobId,
          });
        }
      }
    },
  };
  return { 'customer_package.reconcile': { 1: runner } };
}

export const CUSTOMER_PACKAGE_RECONCILE_HANDLERS: JobHandlers = createPackageReconcileHandlers();
