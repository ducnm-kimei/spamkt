// S6-11a: campaign.notify. Recipients are hand-written from the world's roles (owner `all`; managers
// ma/ma2 approve+create at A; mb manager at B; mc create-only at A; sa sale at A); no production scope
// SQL is imported. Job data, notifications and the bell carry ids and codes only.
import { CAMPAIGN_PUSH_KINDS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createCampaignNotifyHandlers } from '../../src/modules/campaign/campaign-notify.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { json } from '../support/session-http.js';
import { type Campaign, type Key, transitionWorld } from './campaign-transitions.fixture.js';

type Kind = (typeof CAMPAIGN_PUSH_KINDS)[number];
let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.approval(true);
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
});

const act = async (key: Key, id: string, action: string, body: unknown) => {
  const r = await w.call(key, 'POST', `/campaigns/${id}/${action}`, body);
  expect(r.status, r.text).toBe(200);
  return json(r.text) as unknown as Campaign;
};
const run = (campaignId: string, kind: Kind, version: number, tenantId = w.tenant) =>
  (createCampaignNotifyHandlers()['campaign.notify']![1] as JobRunner).run(
    { campaignId, kind, version },
    {
      tenantId,
      jobId: uuidv7(),
      inTenant: (fn) => withTenant(tenantId, fn),
      delay: async () => undefined as never,
      rateLimit: async () => undefined as never,
    },
  );
const who = async (id: string, kind: Kind): Promise<Key[]> => {
  const rows = await w.rows<{ user_id: string }>(
    sql`SELECT user_id::text FROM notifications WHERE ref_id = ${id}::uuid AND kind = ${kind}`,
  );
  const ids = new Set(rows.map((r) => r.user_id));
  return (Object.keys(w.actors) as Key[]).filter((k) => ids.has(w.actors[k].userId)).sort();
};
const queued = async (id: string, kind: Kind) =>
  (
    await w.rows<{ version: number }>(
      sql`SELECT (payload->'data'->>'version')::int AS version FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.notify'
          AND payload->'data'->>'campaignId' = ${id} AND payload->'data'->>'kind' = ${kind}`,
    )
  ).map((r) => r.version);
const submitted = async (key: Key = 'ma') => {
  const d = await w.create(key);
  await act(key, d.id, 'submit', { version: 1 });
  return d.id;
};

it('submit by the creator: approvers only, never the creator, create-only or a foreign owner', async () => {
  const id = await submitted('ma');
  expect(await queued(id, 'campaign_pending_approval')).toEqual([2]);
  await run(id, 'campaign_pending_approval', 2);
  expect(await who(id, 'campaign_pending_approval')).toEqual(['o2', 'owner']);
  await run(id, 'campaign_pending_approval', 2);
  expect(await who(id, 'campaign_pending_approval')).toEqual(['o2', 'owner']);
  await w.approval(false);
  const free = await submitted('ma');
  await run(free, 'campaign_pending_approval', 2);
  expect(await who(free, 'campaign_pending_approval')).toEqual(['ma2', 'o2', 'owner']);
});

it('approve and reject notify only the creator, one row per transition', async () => {
  const ok = await submitted('ma');
  await act('owner', ok, 'approve', { version: 2 });
  expect(await queued(ok, 'campaign_decided')).toEqual([3]);
  await run(ok, 'campaign_decided', 3);
  expect(await who(ok, 'campaign_decided')).toEqual(['ma']);
  const no = await submitted('ma');
  await act('owner', no, 'reject', { version: 2, reason: 'Không' });
  await run(no, 'campaign_decided', 3);
  expect(await who(no, 'campaign_decided')).toEqual(['ma']);
  const keys = await w.rows<{ dedupe_key: string }>(
    sql`SELECT dedupe_key FROM notifications WHERE kind = 'campaign_decided' AND ref_id = ANY(${sql.param([ok, no])}::uuid[])`,
  );
  expect(new Set(keys.map((k) => k.dedupe_key)).size).toBe(2);
});

it('a stale job writes nothing: already decided, or creator lost the role or the branch', async () => {
  const id = await submitted('ma');
  await act('owner', id, 'approve', { version: 2 });
  await run(id, 'campaign_pending_approval', 2);
  expect(await who(id, 'campaign_pending_approval')).toEqual([]);

  const lost = await submitted('mc');
  await act('owner', lost, 'reject', { version: 2, reason: 'Không' });
  // The database is shared by the tests below: put the role back afterwards.
  const saved = await w.rows<{ rows: unknown }>(
    sql`SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) AS rows FROM user_branch_roles r
      WHERE r.user_id = ${w.actors.mc.userId}::uuid`,
  );
  await w.exec(`DELETE FROM user_branch_roles WHERE user_id = $1`, [w.actors.mc.userId]);
  try {
    await run(lost, 'campaign_decided', 3);
    expect(await who(lost, 'campaign_decided')).toEqual([]);
  } finally {
    await w.exec(
      `INSERT INTO user_branch_roles
       SELECT * FROM jsonb_populate_recordset(NULL::user_branch_roles, $1::jsonb)`,
      [JSON.stringify(saved[0]!.rows)],
    );
  }
});

it('auto-pause: create or approve at the branch, not another branch; twice makes no second row', async () => {
  const d = await w.create('ma');
  await w.force(d.id, 'auto_paused');
  await run(d.id, 'campaign_auto_paused', 5);
  const first = await who(d.id, 'campaign_auto_paused');
  expect(first).toEqual(['ma', 'ma2', 'mc', 'o2', 'owner']);
  await run(d.id, 'campaign_auto_paused', 5);
  expect(await who(d.id, 'campaign_auto_paused')).toEqual(first);
  expect(first).not.toContain('mb');
  expect(first).not.toContain('foreign');
});

it('direct schedule and resume enqueue no notify job', async () => {
  const d = await w.create('owner');
  const s = await act('owner', d.id, 'schedule', { version: 1 });
  expect(await queued(d.id, 'campaign_decided')).toEqual([]);
  await act('owner', d.id, 'pause', { version: s.version });
  expect(await queued(d.id, 'campaign_pending_approval')).toEqual([]);
});

it('the bell event carries only user ids', async () => {
  const id = await submitted('ma');
  await run(id, 'campaign_pending_approval', 2);
  const events = await w.rows<{ payload: Record<string, unknown> }>(
    sql`SELECT payload FROM outbox_events WHERE event_type = 'notifications.changed'
      ORDER BY created_at DESC LIMIT 1`,
  );
  expect(Object.keys(events[0]!.payload)).toEqual(['userIds']);
});
