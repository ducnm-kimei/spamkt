// S6-08c: simultaneous approvals: the row lock gives one success per version, the branch lock keeps
// at most 5 scheduled|running per branch.
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { codeOf } from '../support/session-http.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const pending = async () => {
  const d = await w.create('ma');
  const r = await w.call('ma', 'POST', `/campaigns/${d.id}/submit`, { version: 1 });
  expect(r.status, r.text).toBe(200);
  return d.id;
};
const approve = (key: 'owner' | 'o2', id: string) =>
  w.call(key, 'POST', `/campaigns/${id}/approve`, { version: 2 });
const count = async (q: SQL) => (await w.rows<{ n: number }>(q))[0]!.n;

it('approves one version once: one history row, one dispatch job', async () => {
  const id = await pending();
  const replies = await Promise.all([approve('owner', id), approve('o2', id)]);
  expect(replies.map(codeOf).sort()).toEqual(['200', '409 VERSION_CONFLICT']);
  expect(
    await count(sql`SELECT count(*)::int AS n FROM campaign_status_history
      WHERE campaign_id = ${id}::uuid AND to_status = 'scheduled'`),
  ).toBe(1);
  expect(
    await count(sql`SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'queue.job'
      AND payload->>'type' = 'campaign.dispatch' AND payload->'data'->>'campaignId' = ${id}`),
  ).toBe(1);
});

it('keeps the branch at 5 active when two approvals race for the last place', async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  for (let i = 0; i < 4; i++) expect((await approve('owner', await pending())).status).toBe(200);
  const [x, y] = [await pending(), await pending()];
  const replies = await Promise.all([approve('owner', x), approve('o2', y)]);
  expect(replies.map(codeOf).sort()).toEqual(['200', '409 CAMPAIGN_LIMIT_REACHED']);
  expect(
    await count(sql`SELECT count(*)::int AS n FROM campaigns WHERE branch_id = ${w.A}::uuid
      AND status IN ('scheduled', 'running')`),
  ).toBe(5);
});
