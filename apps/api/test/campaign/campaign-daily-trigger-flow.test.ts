// S7-09c: daily producers are available over real HTTP with unchanged permission/scope checks.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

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
    pause_reason = NULL, paused_at = NULL WHERE status IN ('running', 'scheduled')`);
});
const body = (kind = 'event', trigger: object = { type: 'birthday' }) => ({
  name: `Daily ${uuidv7()}`,
  branchId: w.A,
  channelAccountId: w.accA,
  kind,
  trigger,
  segmentId: kind === 'drip' ? w.segA : null,
  steps:
    kind === 'drip'
      ? [
          { delayDays: 0, template: 'Chào {ten_khach}' },
          { delayDays: 1, template: 'Hẹn gặp tại {co_so}' },
        ]
      : [{ delayDays: 0, template: 'Chào {ten_khach}' }],
  endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
});

it.each([
  ['event', { type: 'birthday' }],
  ['drip', { type: 'segment_entry' }],
  ['reactivation', { type: 'reactivation', inactiveDays: 60 }],
] as const)(
  'creates, submits and approves %s / %j, enqueuing one initial tick',
  async (kind, trigger) => {
    const create = await w.call('owner', 'POST', '/campaigns', body(kind, trigger));
    expect(create.status, create.text).toBe(201); // RED before S7-09c: 422 CAMPAIGN_KIND_UNAVAILABLE.
    const draft = json(create.text) as { id: string; version: number };
    const submit = await w.call('owner', 'POST', `/campaigns/${draft.id}/submit`, {
      version: draft.version,
    });
    expect(submit.status, submit.text).toBe(200);
    expect(json(submit.text)).toMatchObject({ status: 'pending_approval', approvedAt: null });
    const pending = json(submit.text) as { version: number };
    // Simulate time spent awaiting approval: the start required by storage is provisional.
    const submittedAt = new Date(Date.now() - 3_600_000).toISOString();
    await w.exec(`UPDATE campaigns SET starts_at = $2::timestamptz WHERE id = $1`, [
      draft.id,
      submittedAt,
    ]);
    expect(
      codeOf(
        await w.call('owner', 'POST', `/campaigns/${draft.id}/approve`, {
          version: pending.version,
        }),
      ),
    ).toBe('403 CAMPAIGN_SELF_APPROVAL');
    const beforeApproval = Date.now();
    const approve = await w.call('o2', 'POST', `/campaigns/${draft.id}/approve`, {
      version: pending.version,
    });
    expect(approve.status, approve.text).toBe(200);
    expect(json(approve.text)).toMatchObject({
      kind,
      trigger,
      status: 'running',
      approvedBy: w.actors.o2.userId,
    });
    const activated = json(approve.text) as { startsAt: string; approvedAt: string };
    expect(activated.startsAt).toBe(activated.approvedAt);
    expect(Date.parse(activated.startsAt)).toBeGreaterThanOrEqual(beforeApproval - 1000);
    expect(Date.parse(activated.startsAt)).toBeLessThanOrEqual(Date.now() + 1000);
    const jobs = await w.rows(sql`SELECT payload->'data' AS data FROM outbox_events
    WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.tick'
      AND payload->'data'->>'campaignId' = ${draft.id}`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({ campaignId: draft.id, version: pending.version + 1 });
  },
);

it('denies birthday creation without campaign.create and outside the actor branch', async () => {
  expect(codeOf(await w.call('sa', 'POST', '/campaigns', body()))).toBe('403 PERMISSION_DENIED');
  expect(codeOf(await w.call('mb', 'POST', '/campaigns', body()))).toBe('404 NOT_FOUND');
});

it('hides another tenant campaign on approval exactly like an unknown id', async () => {
  const create = await w.call('owner', 'POST', '/campaigns', body());
  expect(create.status, create.text).toBe(201);
  const draft = json(create.text) as { id: string; version: number };
  const submit = await w.call('owner', 'POST', `/campaigns/${draft.id}/submit`, {
    version: draft.version,
  });
  expect(submit.status, submit.text).toBe(200);
  const pending = json(submit.text) as { version: number };
  const approve = (id: string) =>
    w.call('foreign', 'POST', `/campaigns/${id}/approve`, { version: pending.version });
  const foreign = await approve(draft.id);
  const absent = await approve(uuidv7());
  expect(codeOf(foreign)).toBe('404 NOT_FOUND');
  expect(codeOf(absent)).toBe('404 NOT_FOUND');
  // requestId identifies the request; the problem body otherwise reveals no resource distinction.
  const { requestId: foreignRequest, ...foreignBody } = json(foreign.text);
  const { requestId: absentRequest, ...absentBody } = json(absent.text);
  expect(typeof foreignRequest).toBe('string');
  expect(typeof absentRequest).toBe('string');
  expect(foreignBody).toEqual(absentBody);
  expect(
    await w.rows(sql`SELECT status, version FROM campaigns WHERE id = ${draft.id}::uuid`),
  ).toEqual([{ status: 'pending_approval', version: pending.version }]);
});

it('rejects reactivation with a birthday trigger as unavailable and writes nothing', async () => {
  const snapshot = () =>
    w.rows(sql`SELECT (SELECT count(*)::int FROM campaigns) AS campaigns,
    (SELECT count(*)::int FROM campaign_status_history) AS history,
    (SELECT count(*)::int FROM outbox_events) AS outbox,
    (SELECT count(*)::int FROM audit_logs) AS audits`);
  const before = await snapshot();
  expect(
    codeOf(await w.call('owner', 'POST', '/campaigns', body('reactivation', { type: 'birthday' }))),
  ).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
  expect(await snapshot()).toEqual(before);
});
