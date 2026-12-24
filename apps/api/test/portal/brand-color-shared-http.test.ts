// S21-05b: the spa has one brand colour. The effective colour is the tenant JSONB colour, then the
// portal column unless it still holds the default; a change from either route writes both.
import {
  contrastRatio,
  PORTAL_DEFAULT_PRIMARY_COLOR,
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
  tenantProfileResponseSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { portalWorld, type PortalActor } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
beforeAll(async () => {
  f = await portalWorld();
});
afterAll(async () => {
  await f?.close();
});
// Fresh colour state for tenant A: no portal row, no tenant colour.
beforeEach(async () => {
  await asOwnerTenant(f.ta, async (c) => {
    await c.query('DELETE FROM portal_settings');
    await c.query("UPDATE tenants SET settings = settings - 'brandColor' WHERE id = $1", [f.ta]);
  });
});

const ok = (r: { status: number; text: string }) => {
  expect(r.status, r.text).toBe(200);
  return JSON.parse(r.text) as unknown;
};
const problem = (r: { status: number; text: string }, status: number, code: string) => {
  expect(r.status, r.text).toBe(status);
  expect(JSON.parse(r.text)).toMatchObject({ code });
};
const tenantView = async (actor: PortalActor = 'owner') =>
  tenantProfileResponseSchema.parse(ok(await f.call(actor, 'GET', '/tenant')));
const portalView = async (actor: PortalActor = 'owner') =>
  portalSettingsViewSchema.parse(ok(await f.call(actor, 'GET', '/portal-settings')));
const portalBody = async (actor: PortalActor = 'owner') =>
  portalSettingsBodySchema.strip().parse((await portalView(actor)).settings);
const put = (b: unknown, actor: PortalActor = 'owner') =>
  f.call(actor, 'PUT', '/portal-settings', b);
const patch = (b: unknown, actor: PortalActor = 'owner') => f.call(actor, 'PATCH', '/tenant', b);
const home = async (actor: PortalActor = 'owner') =>
  portalPublicHomeSchema.parse(
    ok(await f.call(actor, 'GET', '/portal/public/home', undefined, { authorization: '' })),
  );
const manifest = async (actor: PortalActor = 'owner') =>
  portalPublicManifestSchema.parse(
    ok(await f.call(actor, 'GET', '/portal/public/manifest', undefined, { authorization: '' })),
  );
// Enables the portal for tenant A so the public routes answer.
const openPortal = async () => {
  const b = await portalBody();
  ok(await put({ ...b, enabled: true }));
};
const raw = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const t = await tx.execute<{ v: string | null }>(
      sql`SELECT settings->>'brandColor' AS v FROM tenants WHERE id = current_setting('app.tenant_id')::uuid`,
    );
    const p = await tx.execute<{ c: string; version: number }>(
      sql`SELECT primary_color AS c, version FROM portal_settings`,
    );
    return {
      tenant: t.rows[0]?.v ?? null,
      column: p.rows[0]?.c ?? null,
      version: p.rows[0]?.version ?? null,
    };
  });
const auditCounts = () =>
  withTenant(f.ta, async (tx) => {
    const r = await tx.execute<{ action: string; after: unknown }>(
      sql`SELECT action, after FROM audit_logs
        WHERE action IN ('portal.settings_changed', 'tenant.settings_changed') ORDER BY created_at, id`,
    );
    return r.rows;
  });
const seed = (jsonb: string | null, column: string | null) =>
  asOwnerTenant(f.ta, async (c) => {
    if (jsonb !== null)
      await c.query(
        "UPDATE tenants SET settings = jsonb_set(settings, '{brandColor}', to_jsonb($2::text)) WHERE id = $1",
        [f.ta, jsonb],
      );
    if (column !== null)
      await c.query(
        `INSERT INTO portal_settings (tenant_id, enabled, display_name, primary_color, updated_by)
         VALUES ($1, true, 'Spa', $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET primary_color = EXCLUDED.primary_color`,
        [f.ta, column, f.actors.owner.userId],
      );
  });

it('a fresh tenant has no tenant colour, the portal default, and PATCH /tenant creates no portal row', async () => {
  expect((await tenantView()).settings.brandColor).toBeNull();
  expect((await portalView()).settings.primaryColor).toBe(PORTAL_DEFAULT_PRIMARY_COLOR);
  ok(await patch({ brandColor: '#7152b5' }));
  expect((await raw(f.ta)).column).toBeNull();
});

it('owner PUT of a colour writes tenant JSONB and portal column, auditing both without the value', async () => {
  const before = (await auditCounts()).length;
  const b = await portalBody();
  ok(await put({ ...b, primaryColor: '#1f68bc' }));
  expect((await tenantView()).settings.brandColor).toBe('#1f68bc');
  expect(await raw(f.ta)).toMatchObject({ tenant: '#1f68bc', column: '#1f68bc' });
  const added = (await auditCounts()).slice(before);
  expect(added.filter((a) => a.action === 'portal.settings_changed')).toHaveLength(1);
  expect(
    (added.find((a) => a.action === 'portal.settings_changed')!.after as { fields: string[] })
      .fields,
  ).toContain('primary_color');
  const tenantAudits = added.filter((a) => a.action === 'tenant.settings_changed');
  expect(tenantAudits).toHaveLength(1);
  expect((tenantAudits[0]!.after as { settingKeys: string[] }).settingKeys).toEqual([
    'brand_color',
  ]);
  expect(JSON.stringify(added)).not.toContain('1f68bc');
});

it('owner PUT of the portal form propagates to home and manifest on the next request', async () => {
  await openPortal();
  const b = await portalBody();
  ok(await put({ ...b, primaryColor: '#2a7f62' }));
  expect((await home()).spa.primaryColor).toBe('#2a7f62');
  expect((await manifest()).theme_color).toBe('#2a7f62');
});

it('owner PATCH /tenant propagates to the portal view, home and manifest and bumps the version', async () => {
  await openPortal();
  const version = (await raw(f.ta)).version!;
  ok(await patch({ brandColor: '#7152b5' }));
  expect((await portalView()).settings.primaryColor).toBe('#7152b5');
  expect((await home()).spa.primaryColor).toBe('#7152b5');
  expect((await manifest()).theme_color).toBe('#7152b5');
  expect((await raw(f.ta)).version).toBe(version + 1);
});

it('PATCH of the same colour again (as a legacy name) writes and audits nothing', async () => {
  await openPortal();
  ok(await patch({ brandColor: '#7152b5' }));
  const state = await raw(f.ta);
  const audits = (await auditCounts()).length;
  ok(await patch({ brandColor: 'violet' }));
  expect(await raw(f.ta)).toEqual(state);
  expect((await auditCounts()).length).toBe(audits);
});

it('a legacy name in the tenant JSONB beats the portal column, and a name-only PUT keeps JSONB', async () => {
  await seed('teal', '#123456');
  expect((await portalView()).settings.primaryColor).toBe('#087970');
  expect((await home()).spa.primaryColor).toBe('#087970');
  const before = (await auditCounts()).length;
  const b = await portalBody();
  ok(await put({ ...b, displayName: 'Another name' }));
  const added = (await auditCounts()).slice(before);
  expect(added).toHaveLength(1);
  expect((added[0]!.after as { fields: string[] }).fields).not.toContain('primary_color');
  expect(added.some((a) => a.action === 'tenant.settings_changed')).toBe(false);
  expect(await raw(f.ta)).toMatchObject({ tenant: 'teal', column: '#087970' });
});

it('an unusable tenant value falls back to the portal column; a default column means no colour', async () => {
  await seed('rubbish', '#123456');
  expect((await portalView()).settings.primaryColor).toBe('#123456');
  expect((await home()).spa.primaryColor).toBe('#123456');
  expect((await manifest()).theme_color).toBe('#123456');
  await asOwnerTenant(f.ta, async (c) => {
    await c.query("UPDATE tenants SET settings = settings - 'brandColor' WHERE id = $1", [f.ta]);
    await c.query("UPDATE portal_settings SET primary_color = '#b6457f'");
  });
  expect((await tenantView()).settings.brandColor).toBeNull();
  expect((await home()).spa.primaryColor).toBe(PORTAL_DEFAULT_PRIMARY_COLOR);
});

it('a stale portal form loses with 409 after a tenant colour change', async () => {
  await seed(null, '#123456');
  const stale = await portalBody();
  ok(await patch({ brandColor: '#1f68bc' }));
  const before = await raw(f.ta);
  const audits = (await auditCounts()).length;
  problem(await put({ ...stale, primaryColor: '#7152b5' }), 409, 'VERSION_CONFLICT');
  expect(await raw(f.ta)).toEqual(before);
  expect((await auditCounts()).length).toBe(audits);
});

it('a legacy JSONB name changing to the colour already in the column still bumps the version', async () => {
  await seed('teal', '#1f68bc');
  const stale = await portalBody();
  const view = await portalView();
  expect(view.settings.primaryColor).toBe('#087970');
  const v = view.settings.version;
  ok(await patch({ brandColor: '#1f68bc' }));
  expect((await portalView()).settings.version).toBe(v + 1);
  const before = await raw(f.ta);
  const audits = (await auditCounts()).length;
  problem(await put(stale), 409, 'VERSION_CONFLICT');
  expect(await raw(f.ta)).toEqual(before);
  expect((await auditCounts()).length).toBe(audits);
});

it('changing the colour through PUT needs tenant.settings all; other fields do not', async () => {
  await seed(null, '#123456');
  const grant = await f.setPermissions('sale', [{ permission: 'portal.settings', scope: 'all' }]);
  try {
    const b = await portalBody('sale');
    const before = await f.snapshot();
    const jsonb = (await raw(f.ta)).tenant;
    problem(await put({ ...b, primaryColor: '#7152b5' }, 'sale'), 403, 'PERMISSION_DENIED');
    expect(await f.snapshot()).toEqual(before);
    expect((await raw(f.ta)).tenant).toBe(jsonb);
    ok(await put({ ...b, displayName: 'Sale rename' }, 'sale'));
  } finally {
    await grant.revoke();
  }
});

it('a role with portal.settings and tenant.settings all can change the colour on both routes', async () => {
  const grant = await f.setPermissions('sale', [
    { permission: 'portal.settings', scope: 'all' },
    { permission: 'tenant.settings', scope: 'all' },
  ]);
  try {
    const b = await portalBody('sale');
    ok(await put({ ...b, primaryColor: '#1f68bc' }, 'sale'));
    ok(await patch({ brandColor: '#7152b5' }, 'sale'));
    expect(await raw(f.ta)).toMatchObject({ tenant: '#7152b5', column: '#7152b5' });
  } finally {
    await grant.revoke();
  }
});

it('a system Manager cannot PATCH /tenant', async () => {
  problem(await patch({ brandColor: '#7152b5' }, 'mgrA'), 403, 'PERMISSION_DENIED');
});

it('another tenant owner changing the colour leaves this tenant untouched', async () => {
  await openPortal();
  const before = await raw(f.ta);
  const homeBefore = (await home()).spa.primaryColor;
  ok(await patch({ brandColor: '#af3c3a' }, 'ownerB'));
  expect((await tenantView('ownerB')).settings.brandColor).toBe('#af3c3a');
  expect((await tenantView()).settings.brandColor).toBeNull();
  expect(await raw(f.ta)).toEqual(before);
  expect((await home()).spa.primaryColor).toBe(homeBefore);
});

it('a colour too light for white text is darkened, reported and mirrored to the tenant', async () => {
  const b = await portalBody();
  const reply = portalSettingsViewSchema.parse(ok(await put({ ...b, primaryColor: '#ffcc00' })));
  expect(reply.warnings).toEqual(['PRIMARY_COLOR_DARKENED']);
  const stored = reply.settings.primaryColor;
  expect(stored).not.toBe('#ffcc00');
  expect(contrastRatio(stored, '#ffffff')).toBeGreaterThanOrEqual(4.5);
  expect((await tenantView()).settings.brandColor).toBe(stored);
});

it('concurrent PATCH /tenant and PUT /portal-settings never 5xx and end with one colour', async () => {
  await seed(null, '#123456');
  const b = await portalBody();
  const [a, c] = await Promise.all([
    patch({ brandColor: '#7152b5' }),
    put({ ...b, primaryColor: '#1f68bc' }),
  ]);
  for (const r of [a, c]) expect([200, 409], r.text).toContain(r.status);
  const state = await raw(f.ta);
  expect(state.tenant).toBe(state.column);
});
