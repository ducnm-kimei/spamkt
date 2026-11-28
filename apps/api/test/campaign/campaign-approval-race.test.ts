// S6-08c: simultaneous approvals: the row lock gives one success per version, the branch lock keeps
// at most 5 scheduled|running per branch, the segment row lock keeps archive and approval apart.
// S7-06d: the continuous activation helper (behind the closed gate) reloads its row after the lock.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { activateContinuous } from '../../src/modules/campaign/campaign-schedule.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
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

it('never leaves a scheduled campaign on an archived segment when approve races archive', async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  for (let round = 0; round < 4; round++) {
    const created = await w.call('owner', 'POST', '/segments', {
      name: `Đua ${round} ${Date.now()}`,
      branchId: w.A,
      filterVersion: 1,
      filter: { createdFrom: '2011-03-11', createdTo: '2011-03-11' },
    });
    expect(created.status, created.text).toBe(201);
    const seg = json(created.text) as { id: string; version: number };
    const d = await w.create('ma', { segmentId: seg.id });
    const sub = await w.call('ma', 'POST', `/campaigns/${d.id}/submit`, { version: 1 });
    expect(sub.status, sub.text).toBe(200);
    const [a, b] = await Promise.all([
      approve('owner', d.id),
      w.call('o2', 'PATCH', `/segments/${seg.id}`, { version: seg.version, status: 'archived' }),
    ]);
    const outcome = [codeOf(a), codeOf(b)];
    expect([
      ['200', '409 SEGMENT_IN_USE'],
      ['422 CAMPAIGN_SEGMENT_UNAVAILABLE', '200'],
    ]).toContainEqual(outcome);
    const [row] = await w.rows<{ c: string; s: string }>(
      sql`SELECT c.status AS c, s.status AS s FROM campaigns c JOIN segments s ON s.id = c.segment_id
        WHERE c.id = ${d.id}::uuid`,
    );
    expect(row!.c === 'scheduled' && row!.s === 'archived').toBe(false);
    await w.exec(
      `UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
        pause_reason = NULL, paused_at = NULL WHERE id = $1 AND status = 'scheduled'`,
      [d.id],
    );
  }
});

it('approves a continuous campaign once from two real transactions (row reloaded after the lock)', async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  const id = uuidv7();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       segment_id, trigger, steps, starts_at, ends_at, created_by, filter_snapshot, filter_version,
       rules_snapshot, approved_by, approved_at, edited_since_approval)
     VALUES ($1, $2, $3, $4, 'event', 'Liên tục', 'pending_approval', $5,
       '{"type":"birthday"}'::jsonb, '[{"delayDays":0,"template":"Chúc mừng {ten_khach}"}]'::jsonb,
       now() - interval '2 days', now() + interval '20 days', $6, '{}'::jsonb, 1, '{}'::jsonb, $7,
       now() - interval '2 days', true)`,
    [id, w.tenant, w.A, w.accA, w.segA, w.actors.ma.userId, w.actors.owner.userId],
  );
  const audit = new AuditWriter();
  const approveOnce = (key: 'owner' | 'o2') =>
    withTenant(w.tenant, (tx) =>
      activateContinuous(tx, audit, {
        campaignId: id,
        version: 1,
        entry: 'approve',
        actorUserId: w.actors[key].userId,
      }),
    ).then(
      () => 'ok',
      (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
    );
  expect((await Promise.all([approveOnce('owner'), approveOnce('o2')])).sort()).toEqual([
    '409 VERSION_CONFLICT',
    'ok',
  ]);
  expect(
    await count(sql`SELECT count(*)::int AS n FROM campaign_status_history
      WHERE campaign_id = ${id}::uuid AND to_status = 'running'`),
  ).toBe(1);
  expect(
    await count(sql`SELECT count(*)::int AS n FROM audit_logs
      WHERE object_id = ${id}::uuid AND action = 'campaign.approved'`),
  ).toBe(1);
  expect(
    await w.rows<{ type: string }>(sql`SELECT payload->>'type' AS type FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->'data'->>'campaignId' = ${id}
        AND payload->>'type' <> 'campaign.notify'`),
  ).toEqual([{ type: 'campaign.tick' }]);
});
