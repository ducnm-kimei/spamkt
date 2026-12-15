// S6-08c: approve, reject, schedule and resume over real HTTP: Q-52 (a) approval rules, scope,
// tenant, snapshots, the per-branch active limit, the dispatch job, and no rejection reason in
// audit, outbox or history.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import { type Campaign, type Key, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
// Each case starts with approval on and no scheduled/running campaign (the limit is per branch).
beforeEach(async () => {
  await w.approval(true);
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
});

const act = (key: Key, id: string, action: string, body: unknown) =>
  w.call(key, 'POST', `/campaigns/${id}/${action}`, body);
const ok = async (key: Key, id: string, action: string, body: unknown) => {
  const r = await act(key, id, action, body);
  expect(r.status, r.text).toBe(200);
  return json(r.text) as unknown as Campaign;
};
const code = async (key: Key, id: string, action: string, body: unknown) =>
  codeOf(await act(key, id, action, body));
const v = (version: number) => ({ version });
/** A campaign of `key` sent for approval (version 2). */
const pending = async (key: Key = 'ma', extra: Record<string, unknown> = {}) => {
  const d = await w.create(key, extra);
  await ok(key, d.id, 'submit', v(1));
  return d.id;
};
const history = (id: string) =>
  w.rows<{ to_status: string; reason_code: string | null }>(
    sql`SELECT to_status, reason_code FROM campaign_status_history
      WHERE campaign_id = ${id}::uuid ORDER BY created_at, id`,
  );
const jobs = (id: string) =>
  w.rows<{ type: string; data: Record<string, unknown> }>(
    sql`SELECT payload->>'type' AS type, payload->'data' AS data FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.dispatch'
        AND payload->'data'->>'campaignId' = ${id}`,
  );
const audits = (id: string) =>
  w.rows<{ action: string; after: Record<string, unknown> | null }>(
    sql`SELECT action, after FROM audit_logs WHERE object_id = ${id}::uuid ORDER BY created_at`,
  );
const activeInA = async () =>
  (
    await w.rows<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM campaigns WHERE branch_id = ${w.A}::uuid
        AND status IN ('scheduled', 'running')`,
    )
  )[0]!.n;

describe('approve with approval required', () => {
  it('schedules with snapshots, a dispatch job and campaign.approved', async () => {
    const id = await pending('ma');
    const c = await ok('owner', id, 'approve', v(2));
    expect(c).toMatchObject({
      status: 'scheduled',
      version: 3,
      approvedBy: w.actors.owner.userId,
      filterVersion: 1,
      editedSinceApproval: false,
      rejectionReason: null,
    });
    expect(c.filterSnapshot).toMatchObject({ createdFrom: '2011-03-11', createdTo: '2011-03-11' });
    expect(c.rulesSnapshot).toEqual({
      sendWindowStart: '08:00',
      sendWindowEnd: '20:00',
      maxPerCustomer7d: 2,
      autoPauseErrorPct: 10,
    });
    expect(c.approvedAt).toEqual(expect.any(String));
    expect(await jobs(id)).toEqual([{ type: 'campaign.dispatch', data: { campaignId: id } }]);
    const approved = (await audits(id)).filter((a) => a.action === 'campaign.approved');
    expect(approved).toHaveLength(1);
    expect(approved[0]!.after ?? {}).toEqual({});
    expect((await history(id)).at(-1)).toEqual({ to_status: 'scheduled', reason_code: null });
  });

  // S18-06b: a v2 segment is copied as is (version and both lists); later segment edits leave the
  // approved snapshot alone.
  it('snapshots a v2 segment with its lists and keeps it when the segment changes', async () => {
    const seg = uuidv7();
    const filter = {
      createdFrom: '2011-03-11',
      createdTo: '2011-03-11',
      includeCustomerIds: [uuidv7()],
      excludeCustomerIds: [uuidv7()],
    };
    await w.exec(
      `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
       VALUES ($1, current_setting('app.tenant_id')::uuid, $2, 'Bộ lọc v2', $3::jsonb, 2, $4)`,
      [seg, w.A, JSON.stringify(filter), w.actors.owner.userId],
    );
    const id = await pending('ma', { segmentId: seg });
    const c = await ok('owner', id, 'approve', v(2));
    expect(c).toMatchObject({ status: 'scheduled', filterVersion: 2 });
    expect(c.filterSnapshot).toEqual(filter);
    const other = {
      createdFrom: '2011-03-11',
      createdTo: '2011-03-11',
      includeCustomerIds: [uuidv7()],
    };
    await w.exec(`UPDATE segments SET filter = $2::jsonb WHERE id = $1`, [
      seg,
      JSON.stringify(other),
    ]);
    const [stored] = await w.rows<{ snapshot: unknown }>(
      sql`SELECT filter_snapshot AS snapshot FROM campaigns WHERE id = ${id}::uuid`,
    );
    expect(stored?.snapshot).toEqual(filter);
  });

  it('refuses self approval, a branch-scoped approver and the creator owner', async () => {
    const ma = await pending('ma');
    expect(await code('ma', ma, 'approve', v(2))).toBe('403 CAMPAIGN_SELF_APPROVAL');
    expect(await code('ma2', ma, 'approve', v(2))).toBe('403 PERMISSION_DENIED');
    expect(await code('ma2', ma, 'reject', { version: 2, reason: 'Không' })).toBe(
      '403 PERMISSION_DENIED',
    );
    const own = await pending('owner');
    expect(await code('owner', own, 'approve', v(2))).toBe('403 CAMPAIGN_SELF_APPROVAL');
    expect(await code('owner', own, 'reject', { version: 2, reason: 'x' })).toBe(
      '403 CAMPAIGN_SELF_APPROVAL',
    );
    expect((await ok('o2', own, 'approve', v(2))).status).toBe('scheduled');
  });

  it('refuses a role without approve, another branch and another tenant', async () => {
    const id = await pending('ma');
    expect(await code('sa', id, 'approve', v(2))).toBe('403 PERMISSION_DENIED');
    expect(await code('mc', id, 'approve', v(2))).toBe('403 PERMISSION_DENIED');
    expect(await code('mb', id, 'approve', v(2))).toBe('404 NOT_FOUND');
    const foreign = await w.create('foreign');
    expect(await code('owner', foreign.id, 'approve', v(1))).toBe('404 NOT_FOUND');
    expect(await code('owner', uuidv7(), 'approve', v(1))).toBe('404 NOT_FOUND');
  });

  it('refuses a second approval of the same campaign', async () => {
    const id = await pending('ma');
    await ok('owner', id, 'approve', v(2));
    expect(await code('o2', id, 'approve', v(2))).toBe('409 VERSION_CONFLICT');
    expect(await code('o2', id, 'approve', v(3))).toBe('409 INVALID_TRANSITION');
    expect(await jobs(id)).toHaveLength(1);
  });

  it('refuses an archived segment and a start already past', async () => {
    const seg = uuidv7();
    await w.exec(
      `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
       VALUES ($1, current_setting('app.tenant_id')::uuid, $2, 'Lưu trữ',
         '{"createdFrom":"2011-03-11","createdTo":"2011-03-11"}'::jsonb, 1, $3)`,
      [seg, w.A, w.actors.owner.userId],
    );
    const archived = await pending('ma', { segmentId: seg });
    await w.exec(`UPDATE segments SET status = 'archived', archived_at = now() WHERE id = $1`, [
      seg,
    ]);
    expect(await code('owner', archived, 'approve', v(2))).toBe('422 CAMPAIGN_SEGMENT_UNAVAILABLE');
    const past = await pending('ma');
    await w.exec(`UPDATE campaigns SET starts_at = now() - interval '1 minute' WHERE id = $1`, [
      past,
    ]);
    expect(await code('owner', past, 'approve', v(2))).toBe('422 OUTSIDE_SEND_WINDOW');
  });

  it('allows at most 5 scheduled or running campaigns per branch', async () => {
    for (let i = 0; i < 5; i++) await ok('owner', await pending('ma'), 'approve', v(2));
    expect(await activeInA()).toBe(5);
    const sixth = await pending('ma');
    expect(await code('owner', sixth, 'approve', v(2))).toBe('409 CAMPAIGN_LIMIT_REACHED');
    const atB = await pending('owner', {
      branchId: w.B,
      channelAccountId: w.accB,
      segmentId: w.segB,
    });
    expect((await ok('o2', atB, 'approve', v(2))).status).toBe('scheduled');
    expect(await activeInA()).toBe(5);
  });
});

// S15-08c (ADR 0003 M11): entry checks every account of the set, not the primary's branch.
describe('approve over the Zalo account set', () => {
  it('approves an Owner campaign at A whose primary account was created at B', async () => {
    const id = await pending('o2', { channelAccountId: undefined, channelAccountIds: [w.accB] });
    const c = await ok('owner', id, 'approve', v(2));
    expect(c).toMatchObject({ status: 'scheduled', branchId: w.A, channelAccountId: w.accB });
  });

  it('refuses approval once a secondary account of the set is removed', async () => {
    const secondary = uuidv7();
    await w.exec(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, session_state)
       VALUES ($1, $2, $3, 'zalo_personal', 'connected')`,
      [secondary, w.tenant, w.A],
    );
    const id = await pending('o2', {
      channelAccountId: undefined,
      channelAccountIds: [w.accA, secondary],
    });
    await w.exec(
      `UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
         removed_at = now() WHERE id = $1`,
      [secondary],
    );
    expect(await code('owner', id, 'approve', v(2))).toBe('422 CAMPAIGN_CHANNEL_UNAVAILABLE');
  });
});

describe('schedule directly', () => {
  it('lets an all-scope approver schedule their own draft (reason direct)', async () => {
    const d = await w.create('owner');
    const c = await ok('owner', d.id, 'schedule', v(1));
    expect(c).toMatchObject({ status: 'scheduled', approvedBy: w.actors.owner.userId });
    expect((await history(d.id)).at(-1)).toEqual({ to_status: 'scheduled', reason_code: 'direct' });
    expect(await jobs(d.id)).toHaveLength(1);
    expect((await audits(d.id)).map((a) => a.action)).toContain('campaign.approved');
  });

  it('refuses a branch-scoped approver while approval is required', async () => {
    const d = await w.create('ma');
    expect(await code('ma', d.id, 'schedule', v(1))).toBe('403 PERMISSION_DENIED');
    expect(await code('mb', d.id, 'schedule', v(1))).toBe('404 NOT_FOUND');
    expect(await code('owner', await pending('ma'), 'schedule', v(2))).toBe(
      '409 INVALID_TRANSITION',
    );
  });

  it('with approval off, a branch-scoped approver schedules and approves others', async () => {
    await w.approval(false);
    const d = await w.create('ma');
    expect((await ok('ma', d.id, 'schedule', v(1))).status).toBe('scheduled');
    const id = await pending('ma');
    expect(await code('ma', id, 'approve', v(2))).toBe('403 CAMPAIGN_SELF_APPROVAL');
    expect((await ok('ma2', id, 'approve', v(2))).status).toBe('scheduled');
  });
});

describe('reject', () => {
  it('needs a reason of 1 to 500 characters', async () => {
    const id = await pending('ma');
    expect(await code('owner', id, 'reject', v(2))).toBe('400 BAD_REQUEST');
    expect(await code('owner', id, 'reject', { version: 2, reason: '   ' })).toBe(
      '400 BAD_REQUEST',
    );
    expect(await code('owner', id, 'reject', { version: 2, reason: 'a'.repeat(501) })).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('stores the reason only on the campaign, visible to the creator', async () => {
    const id = await pending('ma');
    const reason = `Lý do riêng ${uuidv7()}`;
    const c = await ok('owner', id, 'reject', { version: 2, reason: ` ${reason} ` });
    expect(c).toMatchObject({ status: 'rejected', rejectionReason: reason });
    expect(await jobs(id)).toHaveLength(0);
    expect((await audits(id)).map((a) => a.action)).toContain('campaign.rejected');
    const traces = await w.rows<{ t: string }>(
      sql`SELECT row_to_json(a)::text AS t FROM audit_logs a WHERE object_id = ${id}::uuid
        UNION ALL SELECT row_to_json(o)::text FROM outbox_events o
          WHERE payload->>'campaignId' = ${id} OR payload->'data'->>'campaignId' = ${id}
        UNION ALL SELECT row_to_json(h)::text FROM campaign_status_history h
          WHERE campaign_id = ${id}::uuid`,
    );
    expect(traces.length).toBeGreaterThan(0);
    for (const { t } of traces) expect(t).not.toContain(reason);
    const mine = await w.call('ma', 'GET', `/campaigns/${id}`);
    expect(json(mine.text)).toMatchObject({ rejectionReason: reason });
    expect(codeOf(await w.call('mb', 'GET', `/campaigns/${id}`))).toBe('404 NOT_FOUND');
  });
});

describe('resume', () => {
  /** MA's campaign approved by the owner then paused by `by` (version 4). */
  const paused = async (by: Key = 'ma') => {
    const id = await pending('ma');
    await ok('owner', id, 'approve', v(2));
    await ok(by, id, 'pause', v(3));
    return id;
  };

  it('goes back to scheduled before the start, running after it, a job per version', async () => {
    const early = await paused('ma');
    const c = await ok('ma', early, 'resume', v(4));
    expect(c).toMatchObject({
      status: 'scheduled',
      pauseReason: null,
      pausedAt: null,
      pausedBy: null,
    });
    const resumed = (await audits(early)).filter((a) => a.action === 'campaign.resumed');
    expect(resumed.map((a) => a.after)).toEqual([{ from: 'paused' }]);
    expect(await jobs(early)).toHaveLength(2);
    const late = await paused('ma');
    await w.exec(`UPDATE campaigns SET starts_at = now() - interval '1 minute' WHERE id = $1`, [
      late,
    ]);
    await w.recipient(late, 0, 'pending');
    expect(await ok('ma', late, 'resume', v(4))).toMatchObject({
      status: 'running',
      pausedBy: null,
    });
    expect(await jobs(late)).toHaveLength(2);
  });

  it('after the start, a campaign that never ran (no recipients) goes back to scheduled', async () => {
    const id = await paused('ma');
    await w.exec(`UPDATE campaigns SET starts_at = now() - interval '1 minute' WHERE id = $1`, [
      id,
    ]);
    expect(await ok('ma', id, 'resume', v(4))).toMatchObject({
      status: 'scheduled',
      pausedBy: null,
    });
    expect((await history(id)).at(-1)?.to_status).toBe('scheduled');
    expect(await jobs(id)).toHaveLength(2);
  });

  it('lets a creator resume only their own pause; an approver resumes any', async () => {
    const id = await paused('ma');
    expect(await code('mc', id, 'resume', v(4))).toBe('409 INVALID_TRANSITION');
    expect(await code('sa', id, 'resume', v(4))).toBe('403 PERMISSION_DENIED');
    expect(await code('mb', id, 'resume', v(4))).toBe('404 NOT_FOUND');
    const foreign = await w.create('foreign');
    expect(await code('owner', foreign.id, 'resume', v(1))).toBe('404 NOT_FOUND');
    expect((await ok('owner', id, 'resume', v(4))).status).toBe('scheduled');
  });

  it('auto_paused needs an approver', async () => {
    const d = await w.create('mc');
    await w.force(d.id, 'auto_paused');
    expect(await code('mc', d.id, 'resume', v(1))).toBe('409 INVALID_TRANSITION');
    const c = await ok('owner', d.id, 'resume', v(1));
    expect(c.status).toBe('scheduled');
    const resumed = (await audits(d.id)).filter((a) => a.action === 'campaign.resumed');
    expect(resumed.map((a) => a.after)).toEqual([{ from: 'auto_paused' }]);
  });

  it('refuses a paused campaign edited back to approval', async () => {
    const id = await paused('ma');
    const edit = await w.call('ma', 'PATCH', `/campaigns/${id}`, {
      version: 4,
      name: `Sửa ${uuidv7()}`,
    });
    expect(json(edit.text)).toMatchObject({ status: 'pending_approval', version: 5 });
    expect(await code('ma', id, 'resume', v(5))).toBe('409 INVALID_TRANSITION');
    expect(await code('owner', id, 'resume', v(5))).toBe('409 INVALID_TRANSITION');
  });
});
