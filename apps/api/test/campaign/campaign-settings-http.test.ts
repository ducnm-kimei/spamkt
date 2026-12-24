// S6-08d: GET/PATCH /tenant/campaign over real HTTP. Q-55 (a): a tenant may only tighten the
// platform bounds; tenant.settings only; plan gate; audit with setting codes only, none when unchanged.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(async () => {
  await w.exec(
    `UPDATE tenants SET settings = COALESCE(settings, '{}'::jsonb) - 'campaign'
    WHERE id = $1`,
    [w.tenant],
  );
});

const patch = (body: unknown, key: Key = 'owner') => w.call(key, 'PATCH', '/tenant/campaign', body);
const status = async (body: unknown) => (await patch(body)).status;
const audits = () =>
  w.rows<{ after: Record<string, unknown> }>(
    sql`SELECT after FROM audit_logs WHERE action = 'tenant.settings_changed'
      AND object_id = ${w.tenant}::uuid ORDER BY created_at`,
  );
const DEFAULTS = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
  approvalRequired: true,
  unfriendedLimit: { perHour: 150, perDay: 100_000 },
};

describe('GET /tenant/campaign (S6-08d)', () => {
  it('returns the defaults to the owner', async () => {
    const r = await w.call('owner', 'GET', '/tenant/campaign');
    expect(r.status, r.text).toBe(200);
    expect(json(r.text)).toEqual(DEFAULTS);
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('refuses a user without tenant.settings and a plan without campaign', async () => {
    expect(codeOf(await w.call('ma', 'GET', '/tenant/campaign'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await w.call('noPlan', 'GET', '/tenant/campaign'))).toBe('403 CAMPAIGN_DISABLED');
  });
});

describe('PATCH /tenant/campaign (S6-08d)', () => {
  it('keeps the send window inside 08:00-21:00', async () => {
    expect(await status({ sendWindowStart: '07:59' })).toBe(422);
    expect(await status({ sendWindowStart: '08:00' })).toBe(200);
    expect(await status({ sendWindowEnd: '20:00' })).toBe(200);
    expect(await status({ sendWindowEnd: '21:00' })).toBe(200);
    expect(await status({ sendWindowEnd: '21:01' })).toBe(422);
  });

  it('bounds the per-customer cap and the auto-pause threshold', async () => {
    const caps: number[] = [];
    for (const n of [0, 1, 2, 3]) caps.push(await status({ maxPerCustomer7d: n }));
    expect(caps).toEqual([422, 200, 200, 422]);
    const pcts: number[] = [];
    for (const n of [4, 5, 10, 11]) pcts.push(await status({ autoPauseErrorPct: n }));
    expect(pcts).toEqual([422, 200, 200, 422]);
  });

  it('checks the window against the stored value', async () => {
    const r = await patch({ sendWindowStart: '18:00' });
    expect(r.status, r.text).toBe(200);
    expect(json(r.text)).toMatchObject({ sendWindowStart: '18:00', sendWindowEnd: '20:00' });
    expect(codeOf(await patch({ sendWindowEnd: '17:00' }))).toBe('422 CAMPAIGN_SETTINGS_INVALID');
    const g = await w.call('owner', 'GET', '/tenant/campaign');
    expect(json(g.text)).toMatchObject({ sendWindowStart: '18:00', sendWindowEnd: '20:00' });
  });

  it('refuses an unknown key, a non-object body, a manager and a planless tenant', async () => {
    expect(codeOf(await patch({ foo: 1 }))).toBe('422 CAMPAIGN_SETTINGS_INVALID');
    expect(codeOf(await patch({ approvalRequired: 'yes' }))).toBe('422 CAMPAIGN_SETTINGS_INVALID');
    // Q-55 stays open: turning approval off loosens the default and is refused for now.
    expect(codeOf(await patch({ approvalRequired: false }))).toBe('422 CAMPAIGN_SETTINGS_INVALID');
    expect(codeOf(await patch({ maxPerCustomer7d: 1, approvalRequired: false }))).toBe(
      '422 CAMPAIGN_SETTINGS_INVALID',
    );
    expect((await patch({ approvalRequired: true })).status).toBe(200);
    const g = await w.call('owner', 'GET', '/tenant/campaign');
    expect(json(g.text)).toMatchObject({ approvalRequired: true, maxPerCustomer7d: 2 });
    expect(codeOf(await patch([1]))).toBe('400 BAD_REQUEST');
    expect(codeOf(await patch({ maxPerCustomer7d: 1 }, 'ma'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await patch({ maxPerCustomer7d: 1 }, 'noPlan'))).toBe('403 CAMPAIGN_DISABLED');
  });

  it('saves, audits setting codes only, and writes nothing when unchanged', async () => {
    const before = (await audits()).length;
    const r = await patch({ maxPerCustomer7d: 1, autoPauseErrorPct: 5 });
    expect(r.status, r.text).toBe(200);
    expect(json(r.text)).toEqual({ ...DEFAULTS, maxPerCustomer7d: 1, autoPauseErrorPct: 5 });
    const stored = await w.rows<{ c: Record<string, unknown> }>(
      sql`SELECT settings->'campaign' AS c FROM tenants WHERE id = ${w.tenant}::uuid`,
    );
    expect(stored[0]!.c).toMatchObject({ maxPerCustomer7d: 1, autoPauseErrorPct: 5 });
    const rows = await audits();
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)!.after).toEqual({
      settingKeys: ['campaign_max_per_customer_7d', 'campaign_auto_pause_error_pct'],
    });
    expect((await patch({ maxPerCustomer7d: 1 })).status).toBe(200);
    expect((await patch({})).status).toBe(200);
    expect(await audits()).toHaveLength(before + 1);
  });
});
