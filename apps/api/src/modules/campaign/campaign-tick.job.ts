// S7-07c; erd.md decision 51. Each current-version tick atomically ends a campaign or schedules the
// next hourly tick and this slot's continuous feeder. S7-09a: daily sources scan after the slot commit.
import { campaignTickSlot, campaignTickSlotStart, nextCampaignTickSlot } from '@spamkt/shared';
import { createLogger, LOG, type AppLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scanDailySources } from './campaign-daily.scan.js';
import { reconcileReplies } from './campaign-reply.repository.js';
import {
  applyCampaignTransition,
  stopActiveEnrollments,
} from './campaign-transition.repository.js';
import {
  CAMPAIGN_ENDING_LEAD_MS,
  endingMark,
  endingNoticeSent,
  enqueueCampaignNotify,
} from './campaign-notify.js';
import { lockCampaign } from './campaign-outcome.repository.js';
import { enqueueCampaignDispatch, enqueueCampaignTick } from './campaign-schedule.repository.js';
import {
  appointmentCandidates,
  enrollAppointment,
  enrollNewCustomer,
  enrollPackageExpiring,
  newCustomerCandidates,
  packageCandidates,
  type AppointmentCandidate,
  type NewCustomerCandidate,
  type PackageCandidate,
} from './campaign-enroll.repository.js';

const audit = new AuditWriter();

export function createCampaignTickHandlers(
  deps: { now?: () => number; logger?: AppLogger } = {},
): JobHandlers {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? createLogger('warn');
  const runner: JobRunner = {
    async run(data, job) {
      const campaignId = String(data.campaignId);
      const version = Number(data.version);
      const slot = String(data.slot);
      const start = campaignTickSlotStart(slot);
      const at = now();
      if (at < start) return job.delay(start - at);

      const effective = await job.inTenant(async (tx): Promise<string | null> => {
        const row = await lockCampaign(tx, campaignId);
        if (
          row === undefined ||
          row.kind === 'broadcast' ||
          row.status !== 'running' ||
          row.version !== version
        )
          return null;

        if (row.endsAt === null || now() >= Date.parse(row.endsAt)) {
          await applyCampaignTransition(tx, audit, {
            row,
            to: 'completed',
            version: row.version,
            actorUserId: null,
            reasonCode: 'completed',
            set: [sql`completed_at = clock_timestamp()`],
            audit: { action: 'campaign.stopped', after: { reason: 'completed' } },
          });
          await stopActiveEnrollments(tx, campaignId, 'campaign_ended');
          return null;
        }

        // S7-12: once per ends_at, from 3 days before it; the mark is ends_at, so an extension
        // (a new ends_at) opens a new notice. The job re-checks the campaign when it runs.
        const endsAtMs = Date.parse(row.endsAt);
        // The job is skipped when it runs while the campaign is paused or auto-paused, so each
        // slot queues its own copy until a notice exists for this ends_at.
        const mark = endingMark(endsAtMs);
        if (
          endsAtMs - now() <= CAMPAIGN_ENDING_LEAD_MS &&
          !(await endingNoticeSent(tx, campaignId, mark))
        )
          await enqueueCampaignNotify(tx, campaignId, 'campaign_ending', mark, slot);

        // A late tick (worker or relay outage) jumps to the current slot instead of replaying each
        // missed hour: one feeder per campaign, not one per missed slot.
        const current = campaignTickSlot(now());
        const effective = current > slot ? current : slot;
        await enqueueCampaignTick(tx, campaignId, version, nextCampaignTickSlot(effective));
        await enqueueCampaignDispatch(tx, campaignId, version, effective);
        await tx.execute(sql`UPDATE campaigns SET last_tick_at = clock_timestamp()
          WHERE id = ${campaignId}::uuid`);
        return effective;
      });
      if (effective === null) return;
      await reconcileReplies((fn) => job.inTenant(fn), 100, logger).catch(() => {
        logger.warn(LOG.requestFailed, { code: 'CAMPAIGN_REPLY_RECONCILE_FAILED', count: 1 });
      });
      await scanDailySources(job, {
        campaignId,
        version,
        until: campaignTickSlotStart(nextCampaignTickSlot(effective)),
        now,
      });

      // The durable source scan runs after the tick scheduling transaction commits. Each source is
      // then enrolled in its own tenant transaction, so a single bad source cannot roll back
      // the next tick or another customer's enrollment.
      const scanAt = now();
      let after: AppointmentCandidate | undefined;
      let afterCustomer: NewCustomerCandidate | undefined;
      let afterPackage: PackageCandidate | undefined;
      // Rejected candidates do not stay at the head of this tick's scan. Bound work to five pages;
      // the next tick starts a fresh window and retries any transaction that failed here.
      for (let page = 0; page < 5; page += 1) {
        const scan = await job.inTenant(async (tx) => {
          const { rows } = await tx.execute<{
            status: string;
            trigger: { type: string } | null;
            version: number;
          }>(sql`SELECT status, trigger, version FROM campaigns WHERE id = ${campaignId}::uuid`);
          const campaign = rows[0];
          if (campaign?.status !== 'running' || campaign.version !== version) return null;
          if (campaign.trigger?.type === 'appointment_completed')
            return {
              type: 'appointment_completed' as const,
              candidates: await appointmentCandidates(tx, campaignId, scanAt, 200, after),
            };
          if (campaign.trigger?.type === 'new_customer')
            return {
              type: 'new_customer' as const,
              candidates: await newCustomerCandidates(tx, campaignId, scanAt, 200, afterCustomer),
            };
          if (campaign.trigger?.type === 'package_expiring')
            return {
              type: 'package_expiring' as const,
              candidates: await packageCandidates(tx, campaignId, scanAt, 200, afterPackage),
            };
          return null;
        });
        if (scan === null) return;
        const { candidates } = scan;
        for (const candidate of candidates) {
          try {
            const result = await job.inTenant((tx) => {
              switch (scan.type) {
                case 'new_customer':
                  return enrollNewCustomer(tx, campaignId, candidate.id, now());
                case 'package_expiring':
                  return enrollPackageExpiring(tx, campaignId, candidate.id, now());
                default:
                  return enrollAppointment(tx, campaignId, candidate.id, now());
              }
            });
            if (result === 'cap') return;
            if (result === 'not_running' || result === 'gone') {
              const campaignStillRunning = await job.inTenant(async (tx) => {
                const { rows } = await tx.execute<{
                  status: string;
                  kind: string;
                  trigger: { type: string } | null;
                  version: number;
                }>(sql`SELECT status, kind, trigger, version FROM campaigns
                  WHERE id = ${campaignId}::uuid`);
                const current = rows[0];
                return (
                  current?.status === 'running' &&
                  current.version === version &&
                  ['event', 'drip'].includes(current.kind) &&
                  current.trigger?.type === scan.type
                );
              });
              if (!campaignStillRunning) return;
              // A source from a paused interval is rejected, while the remaining sources proceed.
            }
          } catch {
            // Never log the SQL error, source ids or customer data. The next tick retries this row.
            logger.warn(LOG.requestFailed, {
              code: 'CAMPAIGN_ENROLLMENT_FAILED',
              count: 1,
              tenantId: job.tenantId,
              requestId: job.jobId,
            });
          }
        }
        if (candidates.length < 200) return;
        if (scan.type === 'new_customer')
          afterCustomer = scan.candidates[scan.candidates.length - 1];
        else if (scan.type === 'package_expiring')
          afterPackage = scan.candidates[scan.candidates.length - 1];
        else after = scan.candidates[scan.candidates.length - 1];
      }
    },
  };
  return { 'campaign.tick': { 1: runner } };
}

export const CAMPAIGN_TICK_HANDLERS: JobHandlers = createCampaignTickHandlers();
