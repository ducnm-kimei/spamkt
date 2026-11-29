// S7-07c; erd.md decision 51. Each current-version tick atomically ends a campaign or schedules the
// next hourly tick and this slot's continuous feeder. S7-09a: daily sources scan after the slot commit.
import { campaignTickSlot, campaignTickSlotStart, nextCampaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scanDailySources } from './campaign-daily.scan.js';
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
      await scanDailySources(job, {
        campaignId,
        version,
        until: campaignTickSlotStart(nextCampaignTickSlot(effective)),
        now,
      });
    },
  };
  return { 'campaign.tick': { 1: runner } };
}

export const CAMPAIGN_TICK_HANDLERS: JobHandlers = createCampaignTickHandlers();
