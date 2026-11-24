// S6-09a; CLAUDE.md invariants 1, 6, 8; erd.md decision 42. campaign.dispatch v1 on queue
// `campaign`: waits for starts_at, checks tenant and plan, then in ONE transaction moves
// scheduled → running (system actor: history + outbox, no audit row) and snapshots recipients.
// Feeding the send queue is S6-09b; a running campaign is left as it is here.
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import {
  campaignGate,
  loadForDispatch,
  snapshotRecipients,
} from './campaign-dispatch.repository.js';
import type { CampaignRow } from './campaign.repository.js';
import { applyCampaignTransition } from './campaign-transition.repository.js';

/** Plan without campaign or tenant suspended: look again in an hour. */
export const DISPATCH_GATE_RETRY_MS = 3_600_000;

type Job = Parameters<JobRunner['run']>[1];
type Step = { next: 'done' } | { next: 'delay'; ms: number } | { next: 'start'; row: CampaignRow };

async function dispatch(campaignId: string, job: Job, again: boolean): Promise<void> {
  const step = await job.inTenant(async (tx): Promise<Step> => {
    const row = await loadForDispatch(tx, campaignId);
    if (row === undefined || (row.status !== 'scheduled' && row.status !== 'running'))
      return { next: 'done' };
    if (!(await campaignGate(tx))) return { next: 'delay', ms: DISPATCH_GATE_RETRY_MS };
    if (row.status === 'running') return { next: 'done' };
    const wait = row.startsAt === null ? 0 : Date.parse(row.startsAt) - Date.now();
    return wait > 0 ? { next: 'delay', ms: Math.ceil(wait) } : { next: 'start', row };
  });
  if (step.next === 'delay') return job.delay(step.ms);
  if (step.next === 'done') return;
  const { row } = step;
  try {
    await job.inTenant(async (tx) => {
      // The CAS on version and status first: the loser of a race snapshots nothing.
      await applyCampaignTransition(tx, null, {
        row,
        to: 'running',
        version: row.version,
        actorUserId: null,
        reasonCode: null,
        set: [],
        audit: null,
      });
      await snapshotRecipients(tx, row);
    });
  } catch (error) {
    // Another runner, a pause or a cancel won: re-read once and follow the committed state.
    if (!again && error instanceof AppException && error.code === 'VERSION_CONFLICT')
      return dispatch(campaignId, job, true);
    throw error;
  }
}

const runner: JobRunner = {
  async run(data, job) {
    await dispatch(String(data.campaignId), job, false);
  },
};

export const CAMPAIGN_DISPATCH_HANDLERS: JobHandlers = {
  'campaign.dispatch': { 1: runner },
};
