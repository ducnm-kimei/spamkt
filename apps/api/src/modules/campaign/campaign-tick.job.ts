// S7-07c; erd.md decision 51. Each current-version tick atomically ends a campaign or schedules the
// next hourly tick and this slot's continuous feeder.
import { campaignTickSlot, campaignTickSlotStart, nextCampaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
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
import { appointmentCandidates, enrollAppointment } from './campaign-enroll.repository.js';

const audit = new AuditWriter();

export function createCampaignTickHandlers(deps: { now?: () => number } = {}): JobHandlers {
  const now = deps.now ?? Date.now;
  const runner: JobRunner = {
    async run(data, job) {
      const campaignId = String(data.campaignId);
      const version = Number(data.version);
      const slot = String(data.slot);
      const start = campaignTickSlotStart(slot);
      const at = now();
      if (at < start) return job.delay(start - at);

      const continued = await job.inTenant(async (tx) => {
        const row = await lockCampaign(tx, campaignId);
        if (
          row === undefined ||
          row.kind === 'broadcast' ||
          row.status !== 'running' ||
          row.version !== version
        )
          return false;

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
          return false;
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
        return true;
      });
      if (!continued) return;

      // The durable source scan runs after the tick scheduling transaction commits. Each source is
      // then enrolled in its own tenant transaction, so a single bad appointment cannot roll back
      // the next tick or another customer's enrollment.
      const candidates = await job.inTenant(async (tx) => {
        const { rows } = await tx.execute<{ status: string; trigger: { type: string } | null }>(sql`
          SELECT status, trigger FROM campaigns WHERE id = ${campaignId}::uuid`);
        const campaign = rows[0];
        if (campaign?.status !== 'running' || campaign.trigger?.type !== 'appointment_completed')
          return [];
        return appointmentCandidates(tx, campaignId, now());
      });
      for (const appointmentId of candidates) {
        const result = await job.inTenant((tx) =>
          enrollAppointment(tx, campaignId, appointmentId, now()),
        );
        if (result === 'cap') break;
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
              current.trigger?.type === 'appointment_completed'
            );
          });
          if (!campaignStillRunning) break;
          // `not_running` can also mean the appointment completed during a paused interval; that
          // candidate is skipped while the still-running campaign continues its scan.
        }
      }
    },
  };
  return { 'campaign.tick': { 1: runner } };
}

export const CAMPAIGN_TICK_HANDLERS: JobHandlers = createCampaignTickHandlers();
