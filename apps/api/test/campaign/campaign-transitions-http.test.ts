// S6-08b: campaign edit, submit, pause and cancel over real HTTP: roles, scope, tenant, plan,
// version, status table, history, outbox and audit (never the name or template text).
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import {
  type Campaign,
  type Key,
  localTomorrow,
  transitionWorld,
} from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const act = (key: Key, id: string, action: string, body: unknown) =>
  w.call(
    key,
    action === 'patch' ? 'PATCH' : 'POST',
    `/campaigns/${id}${action === 'patch' ? '' : `/${action}`}`,
    body,
  );
const ok = async (key: Key, id: string, action: string, body: unknown) => {
  const r = await act(key, id, action, body);
  expect(r.status, r.text).toBe(200);
  return json(r.text) as unknown as Campaign;
};
const code = async (key: Key, id: string, action: string, body: unknown) =>
  codeOf(await act(key, id, action, body));
const history = (id: string) =>
  w.rows<{
    from_status: string | null;
    to_status: string;
    actor: string | null;
    reason_code: string | null;
  }>(
    sql`SELECT from_status, to_status, actor_user_id::text AS actor, reason_code
      FROM campaign_status_history WHERE campaign_id = ${id}::uuid ORDER BY created_at, id`,
  );
const audits = (id: string, action?: string) =>
  w.rows<{ action: string; after: Record<string, unknown> | null }>(
    sql`SELECT action, after FROM audit_logs WHERE object_id = ${id}::uuid
      ${action === undefined ? sql`` : sql`AND action = ${action}`} ORDER BY created_at`,
  );
const v1 = { version: 1 };

describe('campaign submit', () => {
  it('submits a draft with history, outbox and audit', async () => {
    const d = await w.create('ma');
    const c = await ok('ma', d.id, 'submit', v1);
    expect(c).toMatchObject({ id: d.id, status: 'pending_approval', version: 2 });
    expect((await history(d.id)).at(-1)).toEqual({
      from_status: 'draft',
      to_status: 'pending_approval',
      actor: w.actors.ma.userId,
      reason_code: null,
    });
    const events = await w.rows<{ payload: Record<string, unknown> }>(
      sql`SELECT payload FROM outbox_events WHERE event_type = 'campaign.status_changed'
        AND payload->>'campaignId' = ${d.id}`,
    );
    expect(events.map((e) => e.payload)).toEqual([
      { campaignId: d.id, from: 'draft', to: 'pending_approval', reasonCode: null },
    ]);
    expect(await audits(d.id, 'campaign.submitted')).toHaveLength(1);
  });

  it('refuses a role without campaign.create, another branch and another tenant', async () => {
    const d = await w.create('ma');
    expect(await code('sa', d.id, 'submit', v1)).toBe('403 PERMISSION_DENIED');
    expect(await code('mb', d.id, 'submit', v1)).toBe('404 NOT_FOUND');
    const foreign = await w.create('foreign');
    expect(await code('owner', foreign.id, 'submit', v1)).toBe('404 NOT_FOUND');
    expect(await code('owner', uuidv7(), 'submit', v1)).toBe('404 NOT_FOUND');
  });

  it('needs a start time, the current version and a submittable status', async () => {
    const d = await w.create('ma', { startsAt: null });
    expect(await code('ma', d.id, 'submit', v1)).toBe('422 OUTSIDE_SEND_WINDOW');
    const fresh = await w.create('ma');
    expect(await code('ma', fresh.id, 'submit', { version: 2 })).toBe('409 VERSION_CONFLICT');
    expect(await code('ma', fresh.id, 'submit', {})).toBe('400 BAD_REQUEST');
    await ok('ma', fresh.id, 'submit', v1);
    expect(await code('ma', fresh.id, 'submit', { version: 2 })).toBe('409 INVALID_TRANSITION');
    for (const status of ['completed', 'cancelled']) {
      const c = await w.create('ma');
      await w.force(c.id, status);
      expect(await code('ma', c.id, 'submit', v1)).toBe('409 INVALID_TRANSITION');
    }
  });
});

describe('campaign pause and cancel', () => {
  it('refuses pause and cancel without a grant, at another branch and in another tenant', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'running');
    const foreign = await w.create('foreign');
    expect(await code('sa', d.id, 'cancel', v1)).toBe('403 PERMISSION_DENIED');
    for (const action of ['pause', 'cancel']) {
      expect(await code('mb', d.id, action, v1)).toBe('404 NOT_FOUND');
      expect(await code('owner', foreign.id, action, v1)).toBe('404 NOT_FOUND');
      expect(await code('owner', uuidv7(), action, v1)).toBe('404 NOT_FOUND');
    }
  });

  it('pauses a running campaign but not a draft', async () => {
    const d = await w.create('ma');
    expect(await code('ma', d.id, 'pause', v1)).toBe('409 INVALID_TRANSITION');
    expect(await code('sa', d.id, 'pause', v1)).toBe('403 PERMISSION_DENIED');
    await w.force(d.id, 'running');
    const c = await ok('ma', d.id, 'pause', v1);
    expect(c).toMatchObject({
      status: 'paused',
      pauseReason: 'manual',
      pausedBy: w.actors.ma.userId,
      version: 2,
    });
    expect(c.pausedAt).not.toBeNull();
    expect((await history(d.id)).at(-1)).toMatchObject({
      from_status: 'running',
      to_status: 'paused',
      reason_code: 'manual',
    });
    expect(await audits(d.id, 'campaign.paused')).toHaveLength(1);
  });

  // A queued recipient without a message (its job still waiting) is skipped too; one with a
  // message is left alone (campaign-send.serial.test.ts).
  it('cancels a paused campaign and skips its pending and unsent queued recipients', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'paused');
    await w.recipient(d.id, 0, 'pending');
    await w.recipient(d.id, 1, 'queued');
    const c = await ok('ma', d.id, 'cancel', v1);
    expect(c).toMatchObject({ status: 'cancelled', pauseReason: null, pausedAt: null });
    expect(c.cancelledAt).not.toBeNull();
    expect(c.recipientCounts).toEqual({
      pending: 0,
      queued: 0,
      sent: 0,
      unknown: 0,
      failed: 0,
      skipped: 2,
    });
    const recipients = await w.rows<{ status: string; reason_code: string | null }>(
      sql`SELECT status, reason_code FROM campaign_recipients WHERE campaign_id = ${d.id}::uuid
        ORDER BY status`,
    );
    expect(recipients).toEqual([
      { status: 'skipped', reason_code: 'campaign_cancelled' },
      { status: 'skipped', reason_code: 'campaign_cancelled' },
    ]);
    expect(await audits(d.id, 'campaign.cancelled')).toHaveLength(1);
    expect(await code('ma', d.id, 'cancel', { version: 2 })).toBe('409 INVALID_TRANSITION');
  });

  it('refuses to cancel a completed campaign', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'completed');
    expect(await code('ma', d.id, 'cancel', v1)).toBe('409 INVALID_TRANSITION');
  });
});

describe('campaign edit', () => {
  it('edits a draft name in place and audits only a CHANGED marker', async () => {
    const d = await w.create('ma');
    const c = await ok('ma', d.id, 'patch', { version: 1, name: '  Tên mới bí mật  ' });
    expect(c).toMatchObject({ status: 'draft', version: 2, name: 'Tên mới bí mật' });
    const rows = await audits(d.id, 'campaign.config_changed');
    expect(rows.map((r) => r.after)).toEqual([{ name: 'changed' }]);
  });

  it('keeps the version and writes no audit when nothing changes', async () => {
    const d = await w.create('ma');
    const c = await ok('ma', d.id, 'patch', { version: 1, name: d.name, template: d.template });
    expect(c).toMatchObject({ status: 'draft', version: 1 });
    expect(await audits(d.id, 'campaign.config_changed')).toEqual([]);
  });

  it('stores the audience options, off by default, and audits a change', async () => {
    const off = {
      messageFirst: false,
      includeOpenConversations: false,
      includeRecentContacts: false,
      lookupUnknown: false,
    };
    const d = await w.create('ma');
    expect(d).toMatchObject({ audienceOptions: off });
    const on = { ...off, messageFirst: true, includeRecentContacts: true, lookupUnknown: false };
    const c = await ok('ma', d.id, 'patch', { version: 1, audienceOptions: on });
    expect(c).toMatchObject({ status: 'draft', version: 2, audienceOptions: on });
    expect((await audits(d.id, 'campaign.config_changed')).map((r) => r.after)).toEqual([
      { audienceOptions: 'changed' },
    ]);
    expect(await ok('ma', d.id, 'patch', { version: 2, audienceOptions: on })).toMatchObject({
      version: 2,
    });
    // Every choice is named: a partial or unknown one is refused.
    for (const audienceOptions of [{ messageFirst: true }, { ...on, optOut: true }])
      expect(await code('ma', d.id, 'patch', { version: 2, audienceOptions })).toBe(
        '400 BAD_REQUEST',
      );
    expect(await w.create('ma', { audienceOptions: on })).toMatchObject({ audienceOptions: on });
  });

  it('sends a paused campaign back to approval when its audience options change', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'paused');
    const audienceOptions = {
      messageFirst: false,
      includeOpenConversations: true,
      includeRecentContacts: false,
      lookupUnknown: false,
    };
    expect(await ok('ma', d.id, 'patch', { version: 1, audienceOptions })).toMatchObject({
      status: 'pending_approval',
      editedSinceApproval: true,
      audienceOptions,
    });
  });

  it('sends an edited paused campaign back to approval', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'paused');
    const c = await ok('ma', d.id, 'patch', {
      version: 1,
      template: 'Nội dung mới {ten_khach}',
      segmentId: w.segA2,
    });
    expect(c).toMatchObject({
      status: 'pending_approval',
      editedSinceApproval: true,
      pauseReason: null,
      pausedAt: null,
      template: 'Nội dung mới {ten_khach}',
      segmentId: w.segA2,
      version: 2,
    });
    expect((await history(d.id)).at(-1)).toMatchObject({
      from_status: 'paused',
      to_status: 'pending_approval',
      reason_code: 'edited',
    });
    const rows = await audits(d.id, 'campaign.config_changed');
    expect(rows.map((r) => r.after)).toEqual([{ template: 'changed', audience: 'changed' }]);
  });

  it('refuses a pending or scheduled campaign, immutable keys and invalid values', async () => {
    const pending = await w.create('ma');
    await ok('ma', pending.id, 'submit', v1);
    expect(await code('ma', pending.id, 'patch', { version: 2, name: 'X' })).toBe(
      '409 INVALID_TRANSITION',
    );
    const scheduled = await w.create('ma');
    await w.force(scheduled.id, 'scheduled');
    expect(await code('ma', scheduled.id, 'patch', { version: 1, name: 'X' })).toBe(
      '409 INVALID_TRANSITION',
    );
    const d = await w.create('ma');
    expect(await code('ma', d.id, 'patch', { version: 1, branchId: w.A })).toBe('400 BAD_REQUEST');
    expect(await code('ma', d.id, 'patch', { version: 1, template: '{la}' })).toBe(
      '422 TEMPLATE_INVALID',
    );
    expect(await code('ma', d.id, 'patch', { version: 1, startsAt: '2001-01-01T09:00:00Z' })).toBe(
      '422 OUTSIDE_SEND_WINDOW',
    );
    expect(await code('ma', d.id, 'patch', { version: 1, segmentId: uuidv7() })).toBe(
      '404 NOT_FOUND',
    );
    expect(await code('ma', d.id, 'patch', { version: 9, name: 'X' })).toBe('409 VERSION_CONFLICT');
    expect(await code('sa', d.id, 'patch', { version: 1, name: 'X' })).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(await code('mb', d.id, 'patch', { version: 1, name: 'X' })).toBe('404 NOT_FOUND');
  });
});

describe('campaign transitions: audit and plan', () => {
  it('never stores the name or template text in any audit row', async () => {
    const name = `Bí mật ${uuidv7()}`;
    // Digit-free marker: a uuid's digit runs read as a phone (TEMPLATE_CONTAINS_PHONE).
    const template = `Mẫu bí mật ${uuidv7().replace(/[\d-]/g, '')} {ten_khach}`;
    const d = await w.create('ma', { name });
    await ok('ma', d.id, 'patch', { version: 1, template, startsAt: localTomorrow('10:00') });
    await ok('ma', d.id, 'submit', { version: 2 });
    await ok('ma', d.id, 'cancel', { version: 3 });
    const rows = await audits(d.id);
    expect(rows.map((r) => r.action)).toEqual([
      'campaign.created',
      'campaign.config_changed',
      'campaign.submitted',
      'campaign.cancelled',
    ]);
    expect(rows[1]!.after).toEqual({ template: 'changed', startsAt: 'changed' });
    const text = JSON.stringify(rows);
    expect(text).not.toContain(name);
    expect(text).not.toContain('Mẫu bí mật');
  });

  it('answers 403 CAMPAIGN_DISABLED on every route without the campaign plan', async () => {
    const id = await w.planlessCampaign();
    for (const action of ['patch', 'submit', 'pause', 'cancel'])
      expect(await code('noPlan', id, action, v1)).toBe('403 CAMPAIGN_DISABLED');
  });
});

describe('campaign transitions: review fixes', () => {
  const setRow = (id: string, set: ReturnType<typeof sql>) =>
    w.rows(sql`UPDATE campaigns SET ${set} WHERE id = ${id}::uuid RETURNING id`);
  const reject = (id: string) =>
    setRow(id, sql`status = 'rejected', rejection_reason = 'Lý do từ chối'`);

  it('resubmits a paused or auto-paused campaign and clears the pause columns', async () => {
    for (const status of ['paused', 'auto_paused']) {
      const d = await w.create('ma');
      await w.force(d.id, status);
      const c = await ok('ma', d.id, 'submit', v1);
      expect(c).toMatchObject({
        status: 'pending_approval',
        pauseReason: null,
        pausedAt: null,
        pausedBy: null,
      });
    }
  });

  it('refuses a null start on a rejected campaign but not on a draft', async () => {
    const r = await w.create('ma');
    await reject(r.id);
    expect(await code('ma', r.id, 'patch', { version: 1, startsAt: null })).toBe(
      '422 OUTSIDE_SEND_WINDOW',
    );
    const d = await w.create('ma');
    expect(await ok('ma', d.id, 'patch', { version: 1, startsAt: null })).toMatchObject({
      status: 'draft',
      startsAt: null,
    });
  });

  it('shows the rejection reason only to the creator or an approver', async () => {
    const reasonOf = async (key: Key) => {
      const d = await w.create('ma');
      await reject(d.id);
      return (await ok(key, d.id, 'cancel', v1)).rejectionReason;
    };
    expect(await reasonOf('mc')).toBeNull();
    expect(await reasonOf('ma')).toBe('Lý do từ chối');
    expect(await reasonOf('owner')).toBe('Lý do từ chối');
    const d = await w.create('ma');
    await reject(d.id);
    expect(
      (await ok('mc', d.id, 'patch', { version: 1, name: 'Khác' })).rejectionReason,
    ).toBeNull();
  });

  it('rechecks the start when a paused campaign goes back to approval', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'paused');
    await setRow(d.id, sql`starts_at = now() - interval '1 day'`);
    expect(await code('ma', d.id, 'patch', { version: 1, name: 'Tên khác' })).toBe(
      '422 OUTSIDE_SEND_WINDOW',
    );
  });

  it('rechecks the segment and the recipient limit on submit', async () => {
    const seg = await w.call('owner', 'POST', '/segments', {
      name: `Nhóm ${uuidv7()}`,
      branchId: w.A,
      filterVersion: 1,
      filter: { createdFrom: '2011-03-11', createdTo: '2011-03-11' },
    });
    const s = json(seg.text) as { id: string; version: number };
    const d = await w.create('ma', { segmentId: s.id });
    const arch = await w.call('owner', 'PATCH', `/segments/${s.id}`, {
      version: s.version,
      status: 'archived',
    });
    expect(arch.status, arch.text).toBe(200);
    expect(await code('ma', d.id, 'submit', v1)).toBe('404 NOT_FOUND');
    const big = await w.create('ma');
    const limits = shared.CAMPAIGN_LIMITS as { recipientsPerCampaign: number };
    const was = limits.recipientsPerCampaign;
    limits.recipientsPerCampaign = 1;
    try {
      expect(await code('ma', big.id, 'submit', v1)).toBe('409 CAMPAIGN_LIMIT_REACHED');
    } finally {
      limits.recipientsPerCampaign = was;
    }
  });
});

describe('campaign transitions: review round 2', () => {
  const recipients = (id: string) =>
    w.rows<{ status: string; reason_code: string | null }>(
      sql`SELECT status, reason_code FROM campaign_recipients WHERE campaign_id = ${id}::uuid`,
    );

  // The queued one has no message yet (its campaign.send job waits on the quota): it was built
  // from the old audience too, and must not be sent after re-approval.
  it('skips pending and unsent queued recipients when a paused campaign changes its audience', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'paused');
    await w.recipient(d.id, 0, 'pending');
    await w.recipient(d.id, 1, 'queued');
    const c = await ok('ma', d.id, 'patch', { version: 1, segmentId: w.segA2 });
    expect(c.recipientCounts).toEqual({
      pending: 0,
      queued: 0,
      sent: 0,
      unknown: 0,
      failed: 0,
      skipped: 2,
    });
    expect(await recipients(d.id)).toEqual([
      { status: 'skipped', reason_code: 'audience_changed' },
      { status: 'skipped', reason_code: 'audience_changed' },
    ]);
  });

  it('keeps pending recipients when a paused campaign changes only its name', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'paused');
    await w.recipient(d.id, 0, 'pending');
    await ok('ma', d.id, 'patch', { version: 1, name: 'Tên khác hẳn' });
    expect(await recipients(d.id)).toEqual([{ status: 'pending', reason_code: null }]);
  });

  it('clears pausedBy when a paused campaign is cancelled', async () => {
    const d = await w.create('ma');
    await w.force(d.id, 'running');
    expect(await ok('ma', d.id, 'pause', v1)).toMatchObject({ pausedBy: w.actors.ma.userId });
    expect(await ok('ma', d.id, 'cancel', { version: 2 })).toMatchObject({ pausedBy: null });
    expect(
      await w.rows<{ paused_by: string | null }>(
        sql`SELECT paused_by::text FROM campaigns WHERE id = ${d.id}::uuid`,
      ),
    ).toEqual([{ paused_by: null }]);
  });
});
