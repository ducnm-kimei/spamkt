// S7-06d: continuous campaign approval, reapproval and the active limit. The public routes stay
// behind the closed rollout gate (HTTP proves 403/404/409 policy first, then 422 and no write); the
// production transaction helpers behind the gate run here on real Postgres as spa_app in withTenant,
// with real row/advisory locks. No recipient, enrollment or message is produced; activation enqueues only the first campaign.tick.
import { type SQL, sql } from 'drizzle-orm';
import { campaignTickSlot } from '@spamkt/shared';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCampaignNotifyHandlers } from '../../src/modules/campaign/campaign-notify.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import * as config from '../../src/modules/campaign/campaign-config.js';
import type { CampaignRow } from '../../src/modules/campaign/campaign.repository.js';
import { findCampaign } from '../../src/modules/campaign/campaign.repository.js';
import * as schedule from '../../src/modules/campaign/campaign-schedule.repository.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const CANARY = 'CANARY-S706d';
const DAY_MS = 86_400_000;
const TRIGGER = { type: 'new_customer', delayMinutes: 60 } as const;
const STEPS = [
  { delayDays: 0, template: `Chào {ten_khach} ${CANARY}` },
  { delayDays: 1, template: 'Bước hai {co_so}' },
  { delayDays: 2, template: 'Bước ba {link_dat_lich}' },
];
const FILTER = { createdFrom: '2011-03-11', createdTo: '2011-03-11' };
const OLD_RULES = { sendWindowStart: '07:07', sendWindowEnd: '19:19', maxPerCustomer7d: 1 };
const audit = new AuditWriter();
const iso = (ms: number) => new Date(ms).toISOString();
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );
const count = async (q: SQL) => (await w.rows<{ n: number }>(q))[0]!.n;

type Status = 'draft' | 'pending_approval' | 'running' | 'paused' | 'auto_paused';
/**
 * A drip campaign written as the table owner (the public create is gated). Non-draft rows carry
 * an approved snapshot (CHECK campaigns_approved) and an old start.
 */
async function continuous(
  o: {
    status?: Status;
    by?: Key;
    branch?: 'A' | 'B';
    segment?: string | null;
    endsAt?: string;
    startsAt?: string | null;
    edited?: boolean;
  } = {},
) {
  const id = uuidv7();
  const status = o.status ?? 'draft';
  const atB = o.branch === 'B';
  const approved = status !== 'draft';
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       segment_id, template, trigger, steps, starts_at, ends_at, created_by, filter_snapshot,
       filter_version, rules_snapshot, approved_by, approved_at, pause_reason, paused_at,
       edited_since_approval)
     VALUES ($1, $2, $3, $4, 'drip', $5, $6, $7, NULL, $8::jsonb, $9::jsonb, $10, $11, $12,
       $13::jsonb, $14, $15::jsonb, $16, $17,
       CASE $6 WHEN 'paused' THEN 'manual' WHEN 'auto_paused' THEN 'error_rate' END,
       CASE WHEN $6 IN ('paused', 'auto_paused') THEN now() END, $18)`,
    [
      id,
      w.tenant,
      atB ? w.B : w.A,
      atB ? w.accB : w.accA,
      `Liên tục ${id}`,
      status,
      o.segment === undefined ? (atB ? w.segB : w.segA) : o.segment,
      JSON.stringify(TRIGGER),
      JSON.stringify(STEPS),
      o.startsAt === undefined ? (approved ? iso(Date.now() - 30 * DAY_MS) : null) : o.startsAt,
      o.endsAt ?? iso(Date.now() + 30 * DAY_MS),
      w.actors[o.by ?? 'ma'].userId,
      approved ? JSON.stringify(FILTER) : null,
      approved ? 1 : null,
      approved ? JSON.stringify(OLD_RULES) : null,
      approved ? w.actors.owner.userId : null,
      approved ? iso(Date.now() - 30 * DAY_MS) : null,
      o.edited ?? status === 'pending_approval',
    ],
  );
  return id;
}

const stored = async (id: string) =>
  (
    await w.rows<{
      status: string;
      version: number;
      starts: string | null;
      ends: string;
      approved: string | null;
      approvedBy: string | null;
      filter: unknown;
      filterVersion: number | null;
      rules: Record<string, unknown> | null;
      edited: boolean;
      pause: string | null;
      baseline: string | null;
      steps: unknown;
    }>(sql`SELECT status, version, starts_at::text AS starts, ends_at::text AS ends,
        approved_at::text AS approved, approved_by::text AS "approvedBy",
        filter_snapshot AS filter, filter_version::int AS "filterVersion",
        rules_snapshot AS rules, edited_since_approval AS edited, pause_reason AS pause,
        segment_baseline_at::text AS baseline, steps
      FROM campaigns WHERE id = ${id}::uuid`)
  )[0]!;
const effects = async (id: string) => ({
  history: await w.rows<{ from: string; to: string; reason: string | null }>(sql`SELECT
      from_status AS from, to_status AS to, reason_code AS reason FROM campaign_status_history
    WHERE campaign_id = ${id}::uuid ORDER BY created_at, id`),
  audits: await w.rows<{ action: string; after: unknown }>(sql`SELECT action, after FROM audit_logs
    WHERE object_id = ${id}::uuid ORDER BY created_at, id`),
  statusEvents: await count(sql`SELECT count(*)::int AS n FROM outbox_events
    WHERE event_type = 'campaign.status_changed' AND payload->>'campaignId' = ${id}`),
  jobs: await w.rows<{ type: string }>(sql`SELECT payload->>'type' AS type FROM outbox_events
    WHERE event_type = 'queue.job' AND payload->'data'->>'campaignId' = ${id} ORDER BY id`),
  recipients: await count(
    sql`SELECT count(*)::int AS n FROM campaign_recipients WHERE campaign_id = ${id}::uuid`,
  ),
  enrollments: await count(
    sql`SELECT count(*)::int AS n FROM campaign_enrollments WHERE campaign_id = ${id}::uuid`,
  ),
  canaries: await count(sql`SELECT ((SELECT count(*) FROM audit_logs
      WHERE object_id = ${id}::uuid AND to_jsonb(audit_logs)::text LIKE ${`%${CANARY}%`})
    + (SELECT count(*) FROM outbox_events WHERE payload::text LIKE ${`%${CANARY}%`}))::int AS n`),
});

const activate = (
  id: string,
  version: number,
  entry: 'approve' | 'schedule' | 'resume',
  key: Key = 'owner',
) =>
  withTenant(w.tenant, (tx) =>
    schedule.activateContinuous(tx, audit, {
      campaignId: id,
      version,
      entry,
      actorUserId: w.actors[key].userId,
    }),
  );
const rowOf = (tx: Tx, id: string) =>
  findCampaign(tx, sql`true`, id, true) as Promise<CampaignRow & { kind: 'drip' }>;
type Next = Parameters<typeof config.requestContinuousReapproval>[2]['next'];
const nextOf = (row: CampaignRow & { kind: 'drip' }, patch: Partial<Next> = {}): Next => ({
  name: row.name,
  segmentId: row.segmentId,
  trigger: row.trigger,
  steps: row.steps,
  endsAt: row.endsAt!,
  ...patch,
});
const reapprovalEdit = (
  id: string,
  patch: (row: CampaignRow & { kind: 'drip' }) => Partial<Next>,
) =>
  withTenant(w.tenant, async (tx) => {
    const row = await rowOf(tx, id);
    return config.requestContinuousReapproval(tx, audit, {
      row,
      version: row.version,
      next: nextOf(row, patch(row)),
      actorUserId: w.actors.owner.userId,
    });
  });
const cancelActive = () =>
  w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(), pause_reason = NULL,
      paused_at = NULL WHERE status IN ('scheduled', 'running')`);

describe('first activation (helper behind the gate)', () => {
  it('runs a draft with zero enrollments: snapshots, history, audit and one tick job', async () => {
    await cancelActive();
    const id = await continuous();
    await w.exec(
      `UPDATE campaigns SET segment_baseline_at = now() - interval '1 day' WHERE id = $1`,
      [id],
    );
    const before = Date.now();
    const row = await activate(id, 1, 'schedule');
    const after = Date.now();
    expect(row).toMatchObject({ id, status: 'running', version: 2 });
    const s = await stored(id);
    expect(s).toMatchObject({
      status: 'running',
      version: 2,
      approvedBy: w.actors.owner.userId,
      filter: FILTER,
      filterVersion: 1,
      edited: false,
      pause: null,
      baseline: null,
    });
    const starts = Date.parse(s.starts!);
    expect(starts).toBeGreaterThanOrEqual(before - 1000);
    expect(starts).toBeLessThanOrEqual(after + 1000);
    expect(Date.parse(s.approved!)).toBe(starts);
    expect(Object.keys(s.rules!).sort()).toEqual(
      ['autoPauseErrorPct', 'maxPerCustomer7d', 'sendWindowEnd', 'sendWindowStart'].sort(),
    );
    const e = await effects(id);
    expect(e.history).toEqual([{ from: 'draft', to: 'running', reason: 'direct' }]);
    expect(e.audits.map((a) => a.action)).toEqual(['campaign.approved']);
    expect(e).toMatchObject({
      statusEvents: 1,
      jobs: [{ type: 'campaign.tick' }],
      recipients: 0,
      enrollments: 0,
    });
    const [tick] = await w.rows<{
      id: string;
      data: { campaignId: string; version: number; slot: string };
    }>(
      sql`SELECT id::text AS id, payload->'data' AS data FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.tick'
          AND payload->'data'->>'campaignId' = ${id}`,
    );
    expect(tick!.data).toMatchObject({ campaignId: id, version: 2 });
    expect([campaignTickSlot(before), campaignTickSlot(after)]).toContain(tick!.data.slot);
    expect(tick!.id).toBe(uuidv5(`${id.toLowerCase()}/tick/2/${tick!.data.slot}`, uuidv5.URL));
    expect(e.canaries).toBe(0);

    const resumed = await continuous({ status: 'auto_paused' });
    await w.exec(
      `UPDATE campaigns SET segment_baseline_at = now() - interval '1 day' WHERE id = $1`,
      [resumed],
    );
    await activate(resumed, 1, 'resume');
    expect(await stored(resumed)).toMatchObject({ status: 'running', version: 2, baseline: null });
    expect((await effects(resumed)).jobs).toEqual([{ type: 'campaign.tick' }]);
  });

  it('delivers the "approved" notification to the creator of a continuous campaign', async () => {
    await cancelActive();
    const id = await continuous({ status: 'pending_approval', by: 'mc' });
    const row = await activate(id, 1, 'approve');
    await (createCampaignNotifyHandlers()['campaign.notify']![1] as JobRunner).run(
      { campaignId: id, kind: 'campaign_decided', version: row.version },
      {
        tenantId: w.tenant,
        jobId: uuidv7(),
        inTenant: (fn) => withTenant(w.tenant, fn),
        delay: async () => undefined as never,
        rateLimit: async () => undefined as never,
      },
    );
    const users = await w.rows<{ user_id: string }>(
      sql`SELECT user_id::text FROM notifications WHERE ref_id = ${id}::uuid AND kind = 'campaign_decided'`,
    );
    expect(users.map((u) => u.user_id)).toEqual([w.actors.mc.userId]);
  });

  it('stores a null filter for a campaign without segment', async () => {
    await cancelActive();
    const id = await continuous({ segment: null });
    await activate(id, 1, 'schedule');
    expect(await stored(id)).toMatchObject({
      status: 'running',
      filter: null,
      filterVersion: null,
    });
  });

  it('runs on a segment matching nobody, never completes it, and a retry changes nothing', async () => {
    await cancelActive();
    const r = await w.call('owner', 'POST', '/segments', {
      name: `Rỗng ${uuidv7()}`,
      branchId: w.A,
      filterVersion: 1,
      filter: { createdFrom: '2001-01-01', createdTo: '2001-01-01' },
    });
    expect(r.status, r.text).toBe(201);
    const id = await continuous({ segment: (json(r.text) as { id: string }).id });
    await activate(id, 1, 'schedule');
    expect(await outcome(activate(id, 1, 'schedule'))).toBe('409 VERSION_CONFLICT');
    expect(await outcome(activate(id, 2, 'schedule'))).toBe('409 INVALID_TRANSITION');
    const e = await effects(id);
    expect((await stored(id)).status).toBe('running');
    expect(e.history).toHaveLength(1);
    expect(e).toMatchObject({ jobs: [{ type: 'campaign.tick' }], recipients: 0, enrollments: 0 });
  });

  it('refuses an end date in the past or beyond 90 days from this approval, writing nothing', async () => {
    await cancelActive();
    for (const endsAt of [iso(Date.now() - 60_000), iso(Date.now() + 90 * DAY_MS + 60_000)]) {
      const id = await continuous({ status: 'pending_approval', endsAt });
      expect(await outcome(activate(id, 1, 'approve'))).toBe('422 END_DATE_INVALID');
      expect(await stored(id)).toMatchObject({ status: 'pending_approval', version: 1 });
      expect((await effects(id)).history).toEqual([]);
    }
  });
});

describe('capacity: at most 5 scheduled|running per branch across all kinds', () => {
  it('lets one of two simultaneous continuous entrants take the last place', async () => {
    await cancelActive();
    for (let i = 0; i < 2; i++) await w.force((await w.create('ma')).id, 'running');
    for (let i = 0; i < 2; i++) await continuous({ status: 'running' });
    const [x, y] = [await continuous(), await continuous()];
    const results = await Promise.all([
      outcome(activate(x, 1, 'schedule')),
      outcome(activate(y, 1, 'schedule', 'o2')),
    ]);
    expect([...results].sort()).toEqual(['409 CAMPAIGN_LIMIT_REACHED', 'ok']);
    expect(
      await count(sql`SELECT count(*)::int AS n FROM campaigns WHERE branch_id = ${w.A}::uuid
        AND status IN ('scheduled', 'running')`),
    ).toBe(5);
    const loser = results[0] === 'ok' ? y : x;
    expect(await stored(loser)).toMatchObject({ status: 'draft', version: 1, starts: null });
    expect((await effects(loser)).history).toEqual([]);
    // The limit is kind-agnostic: a broadcast approval now meets it too.
    const b = await w.create('ma');
    const sub = await w.call('ma', 'POST', `/campaigns/${b.id}/submit`, { version: 1 });
    expect(sub.status, sub.text).toBe(200);
    expect(
      codeOf(await w.call('owner', 'POST', `/campaigns/${b.id}/approve`, { version: 2 })),
    ).toBe('409 CAMPAIGN_LIMIT_REACHED');
  });

  it('counts each branch on its own; drafts are not active', async () => {
    for (let i = 0; i < 5; i++) await continuous({ branch: 'B' });
    const id = await continuous({ branch: 'B' });
    expect(await outcome(activate(id, 1, 'schedule'))).toBe('ok');
    expect(
      await count(sql`SELECT count(*)::int AS n FROM campaigns WHERE branch_id = ${w.B}::uuid
        AND status IN ('scheduled', 'running')`),
    ).toBe(1);
  });
});

describe('reapproval after an edit (helper behind the gate)', () => {
  const edits: [string, (row: CampaignRow & { kind: 'drip' }) => Partial<Next>, string][] = [
    [
      'content',
      (r) => ({ steps: r.steps.map((s, i) => (i ? s : { ...s, template: 'Mới' })) }),
      'steps',
    ],
    [
      'delay',
      (r) => ({ steps: r.steps.map((s, i) => (i === 2 ? { ...s, delayDays: 5 } : s)) }),
      'steps',
    ],
    ['trigger', () => ({ trigger: { type: 'new_customer', delayMinutes: 120 } }), 'trigger'],
    ['segment', () => ({ segmentId: null }), 'audience'],
    ['end', (r) => ({ endsAt: iso(Date.parse(r.endsAt!) + DAY_MS) }), 'endsAt'],
  ];
  for (const status of ['running', 'paused', 'auto_paused'] as const)
    it.each(edits)(
      `sends a ${status} campaign back to approval on a %s edit`,
      async (_, patch, marker) => {
        const id = await continuous({ status });
        const before = await stored(id);
        const saved = await reapprovalEdit(id, patch);
        expect(saved).toMatchObject({ status: 'pending_approval', version: 2 });
        const s = await stored(id);
        expect(s).toMatchObject({
          status: 'pending_approval',
          version: 2,
          edited: true,
          pause: null,
          filter: before.filter,
          filterVersion: before.filterVersion,
          rules: before.rules,
          approved: before.approved,
          approvedBy: before.approvedBy,
          starts: before.starts,
        });
        const e = await effects(id);
        expect(e.history).toEqual([{ from: status, to: 'pending_approval', reason: 'edited' }]);
        expect(e.audits).toEqual([
          { action: 'campaign.config_changed', after: { [marker]: 'changed' } },
        ]);
        // Only the approvers' pending-approval notification; nothing sends while pending.
        expect(e).toMatchObject({
          jobs: [{ type: 'campaign.notify' }],
          recipients: 0,
          enrollments: 0,
          canaries: 0,
        });
      },
    );

  it('keeps a no-op edit unchanged', async () => {
    const id = await continuous({ status: 'running' });
    const saved = await reapprovalEdit(id, () => ({}));
    expect(saved).toMatchObject({ status: 'running', version: 1 });
    expect(await stored(id)).toMatchObject({ status: 'running', version: 1 });
    expect((await effects(id)).history).toEqual([]);
  });

  it('extends the end of an old campaign: reapproval keeps the first start and rechecks the end', async () => {
    await cancelActive();
    const id = await continuous({ status: 'running', endsAt: iso(Date.now() + DAY_MS) });
    const first = await stored(id);
    await reapprovalEdit(id, () => ({ endsAt: iso(Date.now() + 80 * DAY_MS) }));
    expect((await stored(id)).status).toBe('pending_approval');
    const before = Date.now();
    await activate(id, 2, 'approve', 'o2');
    const s = await stored(id);
    expect(s).toMatchObject({ status: 'running', version: 3, starts: first.starts, edited: false });
    expect(Date.parse(s.approved!)).toBeGreaterThanOrEqual(before - 1000);
    expect(s.rules).not.toEqual(OLD_RULES);
    const e = await effects(id);
    expect(e.history.map((h) => h.to)).toEqual(['pending_approval', 'running']);
    expect(e.audits.map((a) => a.action)).toEqual(['campaign.config_changed', 'campaign.approved']);
    // pending_approval -> running notifies the creator like any decision.
    expect(e.jobs.map((j) => j.type).sort()).toEqual([
      'campaign.notify',
      'campaign.notify',
      'campaign.tick',
    ]);
    expect(e.recipients).toBe(0);
  });

  it('skips only the unsent recipients of steps removed on reapproval', async () => {
    await cancelActive();
    const id = await continuous({ status: 'running' });
    const conversations = (
      await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM conversations
        WHERE channel_account_id = ${w.accA}::uuid ORDER BY id LIMIT 2`)
    ).map((r) => r.id);
    const enroll = async (i: number, source: string, type: string) => {
      const e = uuidv7();
      await w.exec(
        `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
           trigger_type, anchor_at, current_step)
         VALUES ($1, $2, $3, (SELECT customer_id FROM conversations WHERE id = $4), $5, $6,
           now() - interval '3 days', 3)`,
        [e, w.tenant, id, conversations[i], source, type],
      );
      return e;
    };
    const [e1, e2, e3] = [
      await enroll(0, 'customer', 'new_customer'),
      await enroll(1, 'customer', 'new_customer'),
      await enroll(0, 'birthday:2026', 'birthday'),
    ];
    const recipient = async (
      e: string,
      i: number,
      step: number,
      status: 'pending' | 'queued' | 'sent',
      linked: boolean,
    ) => {
      const r = uuidv7();
      await w.exec(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
           customer_id, conversation_id, status, enrollment_id, step_no, due_at, queued_at,
           message_id, message_sent_at, decided_at)
         SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, c.customer_id, c.id, $6::text, $7::uuid,
           $8::smallint, now() - interval '1 hour', CASE WHEN $6::text <> 'pending' THEN now() END,
           CASE WHEN $9::boolean THEN $10::uuid END, CASE WHEN $9::boolean THEN now() END,
           CASE WHEN $6::text = 'sent' THEN now() END
         FROM conversations c WHERE c.id = $5::uuid`,
        [r, w.tenant, id, w.accA, conversations[i], status, e, step, linked, uuidv7()],
      );
      return r;
    };
    const kept = [
      await recipient(e1, 0, 1, 'sent', true),
      await recipient(e1, 0, 2, 'pending', false),
      await recipient(e3, 0, 3, 'queued', true),
    ];
    const dropped = [
      await recipient(e2, 1, 3, 'pending', false),
      await recipient(e1, 0, 3, 'queued', false),
    ];
    const snapshot = (ids: string[]) =>
      w.rows(sql`SELECT id::text, status, reason_code, message_id::text, step_no, due_at::text,
          customer_id::text, enrollment_id::text, decided_at IS NOT NULL AS decided
        FROM campaign_recipients WHERE id = ANY(${sql.param(ids)}::uuid[]) ORDER BY id`);
    const keptBefore = await snapshot(kept);
    await reapprovalEdit(id, (r) => ({ steps: r.steps.slice(0, 2) }));
    // Nothing is decided while the edit waits for approval.
    expect((await snapshot(dropped)).map((r) => r['status'])).toEqual(['pending', 'queued']);
    await activate(id, 2, 'approve', 'o2');
    expect(await snapshot(kept)).toEqual(keptBefore);
    expect(
      (await snapshot(dropped)).map((r) => [r['status'], r['reason_code'], r['decided']]),
    ).toEqual([
      ['skipped', 'steps_changed', true],
      ['skipped', 'steps_changed', true],
    ]);
    expect(
      await w.rows(sql`SELECT status, current_step FROM campaign_enrollments
        WHERE id = ANY(${sql.param([e1, e2, e3])}::uuid[])`),
    ).toEqual(Array(3).fill({ status: 'active', current_step: 3 }));
    expect((await effects(id)).recipients).toBe(5);
  });
});

describe('public routes stay gated (HTTP)', () => {
  const post = (key: Key, id: string, action: string, version: number) =>
    w.call(key, 'POST', `/campaigns/${id}/${action}`, { version });
  const unchanged = async (id: string, status: string, version: number) => {
    expect(await stored(id)).toMatchObject({ status, version });
    expect((await effects(id)).history).toEqual([]);
  };

  it('applies the approval policy before the gate while approval is required', async () => {
    await w.approval(true);
    const id = await continuous({ status: 'pending_approval', by: 'ma' });
    expect(codeOf(await post('ma', id, 'approve', 1))).toBe('403 CAMPAIGN_SELF_APPROVAL');
    expect(codeOf(await post('ma2', id, 'approve', 1))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await post('mc', id, 'approve', 1))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await post('mb', id, 'approve', 1))).toBe('404 NOT_FOUND');
    expect(codeOf(await post('foreign', id, 'approve', 1))).toBe('404 NOT_FOUND');
    expect(codeOf(await post('owner', id, 'approve', 9))).toBe('409 VERSION_CONFLICT');
    expect(codeOf(await post('owner', id, 'approve', 1))).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    const draft = await continuous({ by: 'ma' });
    expect(codeOf(await post('ma2', draft, 'schedule', 1))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await post('owner', draft, 'schedule', 1))).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    await unchanged(id, 'pending_approval', 1);
    await unchanged(draft, 'draft', 1);
  });

  it('keeps edit, submit and resume closed with no mutation; pause and cancel reduce activity', async () => {
    await w.approval(false);
    const running = await continuous({ status: 'running' });
    const edit = await w.call('owner', 'PATCH', `/campaigns/${running}`, {
      version: 1,
      endsAt: iso(Date.now() + 40 * DAY_MS),
    });
    expect(codeOf(edit)).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    const noop = await w.call('owner', 'PATCH', `/campaigns/${running}`, { version: 1 });
    expect(noop.status, noop.text).toBe(200);
    await unchanged(running, 'running', 1);
    const draft = await continuous();
    expect(codeOf(await post('owner', draft, 'submit', 1))).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    expect(codeOf(await post('ma2', draft, 'schedule', 1))).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    await unchanged(draft, 'draft', 1);
    const paused = await continuous({ status: 'paused' });
    expect(codeOf(await post('owner', paused, 'resume', 1))).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    await unchanged(paused, 'paused', 1);
    expect(codeOf(await post('owner', running, 'pause', 1))).toBe('200');
    expect(codeOf(await post('owner', running, 'cancel', 2))).toBe('200');
    expect((await stored(running)).status).toBe('cancelled');
    expect((await effects(running)).jobs.filter((j) => j.type !== 'campaign.notify')).toEqual([]);
  });

  it('rechecks the current grant on every call', async () => {
    await w.approval(false);
    const draft = await continuous();
    expect(codeOf(await post('ma2', draft, 'schedule', 1))).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
    await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors.ma2.userId]);
    expect(codeOf(await post('ma2', draft, 'schedule', 1))).toBe('403 PERMISSION_DENIED');
    await unchanged(draft, 'draft', 1);
  });
});
