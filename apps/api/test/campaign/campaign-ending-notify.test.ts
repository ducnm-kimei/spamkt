// S7-12 (US-CMP-25): campaign_ending once per ends_at, 3 days ahead, and campaign_ended; recipients
// are computed when campaign.notify runs (view scope of that moment); ids and codes only.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  CAMPAIGN_ENDING_LEAD_MS,
  createCampaignNotifyHandlers,
  endingMark,
} from '../../src/modules/campaign/campaign-notify.js';
import { createCampaignTickHandlers } from '../../src/modules/campaign/campaign-tick.job.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const DAY_MS = 86_400_000;
let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const iso = (ms: number) => new Date(ms).toISOString();
const ctx = (tenantId: string) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
async function campaign(kind: 'drip' | 'broadcast', endsAt: number | null, status = 'running') {
  const id = uuidv7();
  const now = Date.now();
  const continuous = kind !== 'broadcast';
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       segment_id, template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot,
       filter_version, rules_snapshot, approved_by, approved_at, edited_since_approval)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14,
       '{"createdFrom":"2011-03-11","createdTo":"2011-03-11"}'::jsonb, 1,
       '{"sendWindowStart":"07:07","sendWindowEnd":"19:19","maxPerCustomer7d":1,"autoPauseErrorPct":20}'::jsonb,
       $15, $16, false)`,
    [
      id,
      w.tenant,
      w.A,
      w.accA,
      kind,
      `Secret name ${id}`,
      status,
      w.segA,
      continuous ? null : 'Hello',
      continuous ? JSON.stringify({ type: 'new_customer', delayMinutes: 60 }) : null,
      continuous
        ? JSON.stringify([
            { delayDays: 0, template: 'Hello {ten_khach}' },
            { delayDays: 1, template: 'Step two {co_so}' },
          ])
        : null,
      iso(now - 30 * DAY_MS),
      endsAt === null ? null : iso(endsAt),
      w.actors.ma.userId,
      w.actors.owner.userId,
      iso(now - 30 * DAY_MS),
    ],
  );
  return id;
}
type NotifyJob = { kind: string; version: number };
const notifyJobs = (id: string) =>
  w.rows<NotifyJob>(sql`SELECT payload->'data'->>'kind' AS kind,
      (payload->'data'->>'version')::int AS version FROM outbox_events
    WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.notify'
      AND payload->'data'->>'campaignId' = ${id} ORDER BY created_at, id`);
const rowsOf = (id: string, kind: string) =>
  w.rows<{ user_id: string; dedupe_key: string; conversation_id: string | null }>(
    sql`SELECT user_id::text, dedupe_key, conversation_id::text FROM notifications
      WHERE ref_id = ${id}::uuid AND kind = ${kind}`,
  );
const notify = createCampaignNotifyHandlers()['campaign.notify']![1] as JobRunner;
const runNotify = (campaignId: string, kind: string, version: number) =>
  notify.run({ campaignId, kind, version }, ctx(w.tenant));
async function tick(id: string, at: number, slot = '2000-01-01T00') {
  const row = (
    await w.rows<{ version: number }>(sql`SELECT version FROM campaigns WHERE id = ${id}::uuid`)
  )[0]!;
  const runner = createCampaignTickHandlers({ now: () => at })['campaign.tick']![1] as JobRunner;
  await runner
    .run({ campaignId: id, version: row.version, slot }, ctx(w.tenant))
    .catch((error: unknown) => {
      if (!String(error).includes('UNEXPECTED_DELAY')) throw error;
    });
}

it('queues campaign_ending only inside the 3-day lead, once per ends_at', async () => {
  const now = Date.now();
  const far = await campaign('drip', now + 10 * DAY_MS);
  await tick(far, now);
  expect((await notifyJobs(far)).filter((j) => j.kind === 'campaign_ending')).toEqual([]);

  const near = await campaign('drip', now + 2 * DAY_MS);
  await tick(near, now);
  await tick(near, now + 60 * 60_000);
  const mark = endingMark(Date.parse(iso(now + 2 * DAY_MS)));
  expect((await notifyJobs(near)).filter((j) => j.kind === 'campaign_ending')).toEqual([
    { kind: 'campaign_ending', version: mark },
  ]);
  expect(CAMPAIGN_ENDING_LEAD_MS).toBe(3 * DAY_MS);

  // An extension changes ends_at: a new mark, so a new notice.
  const extended = now + 2.5 * DAY_MS;
  await w.exec(`UPDATE campaigns SET ends_at = $2 WHERE id = $1`, [near, iso(extended)]);
  await tick(near, now + 2 * 60 * 60_000);
  expect(
    (await notifyJobs(near)).filter((j) => j.kind === 'campaign_ending').map((j) => j.version),
  ).toEqual([mark, endingMark(Date.parse(iso(extended)))]);
});

it('campaign_ending: recipients by view scope at send time, one notice on a rerun, stale mark skipped', async () => {
  const now = Date.now();
  const endsAt = now + 2 * DAY_MS;
  const id = await campaign('drip', endsAt);
  const mark = endingMark(Date.parse(iso(endsAt)));
  await runNotify(id, 'campaign_ending', mark);
  await runNotify(id, 'campaign_ending', mark);
  const rows = await rowsOf(id, 'campaign_ending');
  const users = rows.map((r) => r.user_id);
  expect(users).toContain(w.actors.owner.userId);
  expect(users).toContain(w.actors.ma.userId);
  // Branch B manager and the other tenant's owner are outside the campaign's scope.
  expect(users).not.toContain(w.actors.mb.userId);
  expect(users).not.toContain(w.actors.foreign.userId);
  expect(new Set(users).size).toBe(users.length);
  for (const row of rows) {
    expect(row.conversation_id).toBeNull();
    expect(row.dedupe_key).toBe(`campaign_ending:${id}:${mark}`);
  }
  // Stale mark (ends_at moved) or campaign no longer running: nothing.
  await runNotify(id, 'campaign_ending', mark - 1);
  expect(await rowsOf(id, 'campaign_ending')).toHaveLength(rows.length);
  const cancelled = await campaign('drip', endsAt);
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [
    cancelled,
  ]);
  await runNotify(cancelled, 'campaign_ending', mark);
  expect(await rowsOf(cancelled, 'campaign_ending')).toEqual([]);
});

it('a continuous campaign reaching ends_at completes and queues one campaign_ended', async () => {
  const now = Date.now();
  const id = await campaign('drip', now - 60_000);
  await tick(id, now);
  const after = (
    await w.rows<{ status: string; version: number }>(
      sql`SELECT status, version FROM campaigns WHERE id = ${id}::uuid`,
    )
  )[0]!;
  expect(after.status).toBe('completed');
  expect((await notifyJobs(id)).filter((j) => j.kind === 'campaign_ended')).toEqual([
    { kind: 'campaign_ended', version: after.version },
  ]);
  await runNotify(id, 'campaign_ended', after.version);
  await runNotify(id, 'campaign_ended', after.version);
  const users = (await rowsOf(id, 'campaign_ended')).map((r) => r.user_id);
  expect(users).toContain(w.actors.owner.userId);
  expect(users).toContain(w.actors.ma.userId);
  expect(users).not.toContain(w.actors.mb.userId);
  expect(new Set(users).size).toBe(users.length);
  // Not completed (still running): the notice is not sent.
  const running = await campaign('drip', now + DAY_MS);
  await runNotify(running, 'campaign_ended', 1);
  expect(await rowsOf(running, 'campaign_ended')).toEqual([]);
});

it('a skipped ending job is queued again by a later tick until a notice exists', async () => {
  const now = Date.now();
  const id = await campaign('drip', now + 2 * DAY_MS);
  const mark = endingMark(Date.parse(iso(now + 2 * DAY_MS)));
  await tick(id, now, '2000-01-01T00');
  // The campaign was paused when the first job ran: it sent nothing.
  await w.exec(
    `UPDATE campaigns SET status = 'paused', pause_reason = 'manual', paused_at = now() WHERE id = $1`,
    [id],
  );
  await runNotify(id, 'campaign_ending', mark);
  expect(await rowsOf(id, 'campaign_ending')).toEqual([]);
  await w.exec(
    `UPDATE campaigns SET status = 'running', pause_reason = NULL, paused_at = NULL WHERE id = $1`,
    [id],
  );
  await tick(id, now + 3_600_000, '2000-01-01T01');
  expect((await notifyJobs(id)).filter((j) => j.kind === 'campaign_ending')).toHaveLength(2);
  await runNotify(id, 'campaign_ending', mark);
  expect((await rowsOf(id, 'campaign_ending')).length).toBeGreaterThan(0);
  // A notice now exists: later ticks queue nothing more.
  await tick(id, now + 2 * 3_600_000, '2000-01-01T02');
  expect((await notifyJobs(id)).filter((j) => j.kind === 'campaign_ending')).toHaveLength(2);
});
