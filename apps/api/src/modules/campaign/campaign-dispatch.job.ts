// S6-09a; CLAUDE.md invariants 1, 6, 8; erd.md decision 42. campaign.dispatch v1 on queue
// `campaign`: waits for starts_at, checks tenant and plan, then in ONE transaction moves
// scheduled → running (system actor: history + outbox, no audit row) and snapshots recipients.
// S6-09b: a running campaign is then fed in ticks that re-schedule the job (delay): at most
// FEED_BATCH pending recipients per tick, one transaction each (campaign-feed.repository.ts).
// No recipient left pending ends the job, unless some are still queued without a message (they
// may come back to pending from campaign.send): then it looks again later. A queued recipient whose
// send job is lost is skipped send_expired after CAMPAIGN_QUEUED_MAX_MS, so the job always ends.
// S6-10a: each tick first settles queued recipients whose message is already final (a safety net),
// then skips send_expired those whose message is still not final after CAMPAIGN_QUEUED_MAX_MS (its
// message.send job lost); the job stays alive while a fresh queued recipient's message is
// unsettled, then completes the campaign in a transaction of its own (campaigns FOR UPDATE first,
// campaign-outcome.repository.ts).
// S6-10b: inside the send window, each tick locks the campaign row before any recipient row (the
// order of the send-side evaluation and prepareCampaignSend), settles final results, then evaluates
// the campaign (auto-pause on the error rate, or completion), so an evaluation lost after a send
// result is redone here. Outside the window a tick only waits (a campaign is never completed then).
// S6-10c (Q-53 (a), Q-19 (a), decision 49): each tick of a running campaign first checks the tenant
// and the account (the durable path; pub/sub in campaign-stop.consumer.ts has no replay): a
// suspended tenant pauses all its running campaigns tenant_suspended, a removed or down account
// (qr_required, taken_over, blocked) pauses all running campaigns of the account channel_down, and
// the job ends, before any recipient is fed. Never from an old result: a resumed campaign runs again
// once the account is up. A due scheduled campaign of a suspended tenant still starts (scheduled ->
// running), so its first tick pauses it before any send.
// Owner 26/12/2026: each tick also adds the customers an uploaded list brought since the last one
// (campaign-list-follow.repository.ts); while that list is looked up the campaign does not complete.
// Reply reconciliation failures log only a static code and count.
import {
  HOUR_MS,
  type CampaignRules,
  isInSendWindow,
  type PhoneLookupResult,
  nextWindowStart,
  WINDOW_CLOSED_RETRY_MS,
} from '@spamkt/shared';
import { createLogger, LOG, type AppLogger } from '@spamkt/logger';
import {
  classify,
  JobError,
  type JobHandlers,
  type JobRunner,
} from '../../platform/queue/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import {
  accountDown,
  campaignGate,
  loadForDispatch,
  snapshotRecipients,
  tenantSuspended,
} from './campaign-dispatch.repository.js';
import {
  expireStaleRecipients,
  expireUnsettledRecipients,
  FEED_BATCH,
  feedOne,
  type FeedResult,
  feedRules,
  hasUnfinishedRecipients,
  nextLookupRecipientId,
  pendingRecipientIds,
} from './campaign-feed.repository.js';
import { addListNewcomers } from './campaign-list-follow.repository.js';
import { settleLookup } from './campaign-lookup.repository.js';
import {
  advanceCandidates,
  advanceEnrollment,
  dueStepRecipientIds,
  feedStepOne,
} from './campaign-step-feed.repository.js';
import type { CampaignRow } from './campaign.repository.js';
import {
  evaluateCampaign,
  hasUnsettledRecipients,
  lockCampaign,
  pauseRunningCampaigns,
  syncSettledRecipients,
} from './campaign-outcome.repository.js';
import { applyCampaignTransition } from './campaign-transition.repository.js';
import { reconcileReplies } from './campaign-reply.repository.js';

/** Plan without campaign or tenant suspended: look again in an hour. */
export const DISPATCH_GATE_RETRY_MS = 3_600_000;
/** A passing fault after the job's last retry: try again later. */
export const DISPATCH_FAULT_RETRY_MS = 5 * 60_000;
/** Pause between two feed ticks of a running campaign. */
export const FEED_TICK_MS = 5_000;
/** The account already holds MAX_WAITING_PER_ACCOUNT queued recipients, or nothing is pending but
 * recipients still wait for campaign.send: look again later. */
export const FEED_FULL_RETRY_MS = 60_000;
/** Continuous campaigns yield no later than the next minute, including closed-window retries. */
export const CONTINUOUS_MAX_DELAY_MS = 60_000;

type Job = Parameters<JobRunner['run']>[1];
type Clock = () => number;
/** Asks Zalo who has a phone, through the gateway's own hourly limit. */
export type CampaignLookupFn = (input: {
  tenantId: string;
  channelAccountId: string;
  phone: string;
}) => Promise<PhoneLookupResult>;
type Step =
  | { next: 'done' }
  | { next: 'delay'; ms: number }
  | { next: 'start'; row: CampaignRow }
  | { next: 'feed' }
  | { next: 'continuous' };
type Tick =
  | { next: 'done' }
  | { next: 'complete' }
  | { next: 'delay'; ms: number; reconcile?: boolean }
  | {
      next: 'feed';
      rules: CampaignRules;
      strangerIds: string[];
      friendIds: string[];
      lookupId: string | null;
    };

/** One feed tick of a running campaign; always ends in a delay, unless nothing is left to feed
 * (no pending recipient, none queued without a message, none whose message is unsettled): then the
 * campaign completes and the job ends. */
async function feed(
  campaignId: string,
  job: Job,
  now: Clock,
  logger: AppLogger,
  lookup: CampaignLookupFn | undefined,
): Promise<void> {
  const tick = await job.inTenant(async (tx): Promise<Tick> => {
    const row = await loadForDispatch(tx, campaignId);
    if (row?.status !== 'running') return { next: 'done' };
    // Before the gate and any campaign row lock (pauseRunningCampaigns locks in id order).
    if (await tenantSuspended(tx)) {
      await pauseRunningCampaigns(tx, { tenant: true }, 'tenant_suspended');
      return { next: 'done' };
    }
    if (await accountDown(tx, row.channelAccountId)) {
      await pauseRunningCampaigns(tx, { accountId: row.channelAccountId }, 'channel_down');
      return { next: 'done' };
    }
    if (!(await campaignGate(tx))) return { next: 'delay', ms: DISPATCH_GATE_RETRY_MS };
    const rules = await feedRules(tx, row);
    const t = now();
    // `HH:MM` strings of one length compare as times.
    if (rules.sendWindowStart >= rules.sendWindowEnd)
      return { next: 'delay', ms: WINDOW_CLOSED_RETRY_MS };
    if (!isInSendWindow(t, rules.sendWindowStart, rules.sendWindowEnd))
      return { next: 'delay', ms: nextWindowStart(t, rules.sendWindowStart) - t };
    // The campaign row first, then recipient rows (campaign-outcome.repository.ts lock order).
    const locked = await lockCampaign(tx, campaignId);
    if (locked?.status !== 'running') return { next: 'done' };
    await expireStaleRecipients(tx, campaignId);
    await syncSettledRecipients(tx, campaignId);
    await addListNewcomers(tx, locked);
    if ((await evaluateCampaign(tx, campaignId)) !== 'none') return { next: 'done' };
    await expireUnsettledRecipients(tx, campaignId);
    const strangerIds = await pendingRecipientIds(tx, campaignId, FEED_BATCH, false);
    const friendIds = await pendingRecipientIds(tx, campaignId, FEED_BATCH, true);
    // Nothing pending: one statement over pending and queued-without-message decides whether to
    // look again (a recipient campaign.send just sent back to pending); then a queued recipient
    // whose message has no final result yet keeps the job alive; else the campaign completes.
    const lookupId = await nextLookupRecipientId(tx, campaignId);
    if (strangerIds.length === 0 && friendIds.length === 0 && lookupId === null) {
      if (await hasUnfinishedRecipients(tx, campaignId))
        return { next: 'delay', ms: FEED_FULL_RETRY_MS, reconcile: true };
      if (await hasUnsettledRecipients(tx, campaignId))
        return { next: 'delay', ms: FEED_FULL_RETRY_MS, reconcile: true };
      return { next: 'complete' };
    }
    return { next: 'feed', rules, strangerIds, friendIds, lookupId };
  });
  if (tick.next === 'complete' || (tick.next === 'delay' && tick.reconcile))
    await reconcileReplies((fn) => job.inTenant(fn), 100, logger).catch(() => {
      logger.warn(LOG.requestFailed, { code: 'CAMPAIGN_REPLY_RECONCILE_FAILED', count: 1 });
    });
  if (tick.next === 'delay') return job.delay(tick.ms);
  if (tick.next === 'done') return;
  if (tick.next === 'complete') {
    // Its own transaction (campaign row first). 'none': a recipient came back meanwhile (look
    // again) or the campaign is no longer running (the next tick ends the job).
    if ((await job.inTenant((tx) => evaluateCampaign(tx, campaignId))) !== 'none') return;
    return job.delay(FEED_FULL_RETRY_MS);
  }
  const one = (recipientId: string, t: number) =>
    job.inTenant((tx) => feedOne(tx, { campaignId, recipientId, rules: tick.rules, now: t }));
  let wait = Infinity;
  // Strangers first: at most one goes out, and their wait never holds the friends back.
  for (const ids of [tick.strangerIds, tick.friendIds]) {
    if (ids.length === 0) continue;
    const group = await feedGroup(ids, now, one);
    if (group === 'stopped') return;
    if (group === 'full') {
      wait = FEED_FULL_RETRY_MS;
      break;
    }
    wait = Math.min(wait, group.deferMs ?? FEED_TICK_MS);
  }
  if (wait === Infinity) wait = FEED_FULL_RETRY_MS;
  // Lookups have a pace of their own: a full message queue or quota does not hold them back.
  if (tick.lookupId !== null) {
    const next = await lookUpOne(campaignId, tick.lookupId, tick.rules, job, now, lookup);
    if (next === 'stopped') return;
    wait = Math.min(wait, next);
  }
  return job.delay(wait);
}

/** Feeds one group (friends or strangers) in order, up to the first recipient who must wait. */
async function feedGroup(
  ids: readonly string[],
  now: Clock,
  one: (recipientId: string, t: number) => Promise<FeedResult>,
): Promise<'stopped' | 'full' | { deferMs: number | null; worked: boolean }> {
  let worked = false;
  for (const id of ids) {
    const t = now();
    const result = await one(id, t);
    if (result === 'stopped' || result === 'full') return result;
    if (typeof result === 'object' && 'defer' in result)
      return { deferMs: Math.max(1_000, result.defer - t), worked };
    if (result === 'queued' || result === 'skipped') worked = true;
  }
  return { deferMs: null, worked };
}

/** Looks one recipient's phone up when the account's turn has come; answers when to tick again. */
async function lookUpOne(
  campaignId: string,
  recipientId: string,
  rules: CampaignRules,
  job: Job,
  now: Clock,
  lookup: CampaignLookupFn | undefined,
): Promise<number | 'stopped'> {
  const t = now();
  const result = await job.inTenant((tx) =>
    feedOne(tx, { campaignId, recipientId, rules, now: t }),
  );
  if (result === 'stopped') return 'stopped';
  if (typeof result !== 'object') return FEED_TICK_MS;
  if ('defer' in result) return Math.max(1_000, result.defer - t);
  if ('lookupIn' in result) return Math.max(1_000, Math.ceil(result.lookupIn));
  const { account, phone } = result.lookup;
  const binding = { tenantId: job.tenantId, channelAccountId: account, phone };
  // Outside any transaction: the gateway round trip. An error may quote the phone, so it is dropped.
  const answer: PhoneLookupResult =
    lookup === undefined
      ? { ...binding, status: 'not_connected' }
      : await lookup(binding).catch(() => ({
          ...binding,
          status: 'failed' as const,
          reason: 'provider_error' as const,
        }));
  try {
    await job.inTenant((tx) => settleLookup(tx, recipientId, result.lookup, answer));
  } catch {
    // Written by someone else meanwhile: a try of this recipient, never the end of the campaign.
    const failed = { ...binding, status: 'failed', reason: 'provider_error' } as const;
    await job.inTenant((tx) => settleLookup(tx, recipientId, result.lookup, failed));
  }
  return FEED_TICK_MS;
}

type ContinuousTick =
  | { next: 'done' }
  | { next: 'delay'; ms: number }
  | {
      next: 'feed';
      rules: CampaignRules;
      enrollmentIds: string[];
      strangerIds: string[];
      friendIds: string[];
    };

async function feedContinuous(campaignId: string, job: Job, now: Clock): Promise<void> {
  const slotEnd = Math.floor((job.addedAt ?? now()) / HOUR_MS) * HOUR_MS + HOUR_MS;
  if (now() >= slotEnd) return;

  const tick = await job.inTenant(async (tx): Promise<ContinuousTick> => {
    const row = await loadForDispatch(tx, campaignId);
    if (row?.status !== 'running') return { next: 'done' };
    if (await tenantSuspended(tx)) {
      await pauseRunningCampaigns(tx, { tenant: true }, 'tenant_suspended');
      return { next: 'done' };
    }
    if (await accountDown(tx, row.channelAccountId)) {
      await pauseRunningCampaigns(tx, { accountId: row.channelAccountId }, 'channel_down');
      return { next: 'done' };
    }
    if (!(await campaignGate(tx))) return { next: 'done' };
    const rules = await feedRules(tx, row);
    const t = now();
    if (rules.sendWindowStart >= rules.sendWindowEnd)
      return { next: 'delay', ms: CONTINUOUS_MAX_DELAY_MS };
    if (!isInSendWindow(t, rules.sendWindowStart, rules.sendWindowEnd))
      return {
        next: 'delay',
        ms: Math.max(
          1,
          Math.min(CONTINUOUS_MAX_DELAY_MS, nextWindowStart(t, rules.sendWindowStart) - t),
        ),
      };

    await lockCampaign(tx, campaignId);
    await expireStaleRecipients(tx, campaignId);
    await syncSettledRecipients(tx, campaignId);
    if ((await evaluateCampaign(tx, campaignId)) !== 'none') return { next: 'done' };
    await expireUnsettledRecipients(tx, campaignId);
    return {
      next: 'feed',
      rules,
      enrollmentIds: await advanceCandidates(tx, campaignId, FEED_BATCH),
      strangerIds: await dueStepRecipientIds(tx, campaignId, FEED_BATCH, t, false),
      friendIds: await dueStepRecipientIds(tx, campaignId, FEED_BATCH, t, true),
    };
  });

  if (tick.next === 'delay') return job.delay(Math.min(CONTINUOUS_MAX_DELAY_MS, tick.ms));
  if (tick.next === 'done') return;

  let didWork = false;
  for (const enrollmentId of tick.enrollmentIds) {
    const result = await job.inTenant((tx) =>
      advanceEnrollment(tx, { campaignId, enrollmentId, now: now() }),
    );
    if (result === 'stopped') return;
    if (result === 'created' || result === 'completed') didWork = true;
  }
  const one = (recipientId: string, t: number) =>
    job.inTenant((tx) => feedStepOne(tx, { campaignId, recipientId, rules: tick.rules, now: t }));
  let wait = CONTINUOUS_MAX_DELAY_MS;
  let deferred = false;
  for (const ids of [tick.strangerIds, tick.friendIds]) {
    const group = await feedGroup(ids, now, one);
    if (group === 'stopped') return;
    if (group === 'full') return job.delay(CONTINUOUS_MAX_DELAY_MS);
    if (group.deferMs !== null) {
      deferred = true;
      wait = Math.min(wait, group.deferMs);
    } else if (group.worked) wait = FEED_TICK_MS;
  }
  return job.delay(didWork && !deferred ? FEED_TICK_MS : wait);
}

async function dispatch(
  campaignId: string,
  job: Job,
  now: Clock,
  logger: AppLogger,
  lookup: CampaignLookupFn | undefined,
  again: boolean,
): Promise<void> {
  const step = await job.inTenant(async (tx): Promise<Step> => {
    const row = await loadForDispatch(tx, campaignId);
    if (row === undefined) return { next: 'done' };
    if (row.kind !== 'broadcast')
      return row.status === 'running' ? { next: 'continuous' } : { next: 'done' };
    if (row.status !== 'scheduled' && row.status !== 'running') return { next: 'done' };
    if (row.status === 'running') return { next: 'feed' };
    const wait = row.startsAt === null ? 0 : Date.parse(row.startsAt) - now();
    if (!(await campaignGate(tx))) {
      // A due campaign of a suspended tenant starts so that its first feed tick pauses it
      // tenant_suspended (decision 49); a plan without campaign keeps waiting.
      if (wait <= 0 && (await tenantSuspended(tx))) return { next: 'start', row };
      return { next: 'delay', ms: DISPATCH_GATE_RETRY_MS };
    }
    return wait > 0 ? { next: 'delay', ms: Math.ceil(wait) } : { next: 'start', row };
  });
  if (step.next === 'delay') return job.delay(step.ms);
  if (step.next === 'done') return;
  if (step.next === 'continuous') return feedContinuous(campaignId, job, now);
  if (step.next === 'feed') return feed(campaignId, job, now, logger, lookup);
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
      return dispatch(campaignId, job, now, logger, lookup, true);
    throw error;
  }
  return row.kind === 'broadcast'
    ? feed(campaignId, job, now, logger, lookup)
    : feedContinuous(campaignId, job, now);
}

export function createCampaignDispatchHandlers(
  deps: { now?: () => number; logger?: AppLogger; lookup?: CampaignLookupFn } = {},
): JobHandlers {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? createLogger('warn');
  const runner: JobRunner = {
    async run(data, job) {
      let delaying = false;
      const tracked: Job = {
        ...job,
        delay: (ms) => {
          delaying = true;
          return job.delay(ms);
        },
      };
      try {
        await dispatch(String(data.campaignId), tracked, now, logger, deps.lookup, false);
      } catch (error) {
        // A campaign lasts days, its job's retries are eight in all: once spent, a passing fault
        // only waits, else the campaign would stay running with nobody feeding it.
        if (delaying || job.finalAttempt !== true || !(classify(error) instanceof JobError))
          throw error;
        logger.warn(LOG.requestFailed, { code: 'CAMPAIGN_DISPATCH_FAULT', count: 1 });
        return job.delay(DISPATCH_FAULT_RETRY_MS);
      }
    },
  };
  return { 'campaign.dispatch': { 1: runner } };
}

export const CAMPAIGN_DISPATCH_HANDLERS: JobHandlers = createCampaignDispatchHandlers();
