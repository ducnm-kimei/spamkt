// S23-01b: the opaque icons sit on the brand colour, so both colour paths (PATCH /tenant and PUT
// /portal-settings) render a new icon set and remove the old one; no change, no new set; a refused
// change leaves the version alone; a legacy logo (no version) gets a set, an unreadable one is left.
import { portalSettingsBodySchema, portalSettingsViewSchema } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { tenants } from '../../src/db/schema/index.js';
import { BrandIconService } from '../../src/modules/tenant/brand-icon.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { BRAND_ICON_NAMES, BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { keys, OLD, putObject, putUploadObject, realImage } from '../support/branding-fixture.js';
import { config } from '../support/session-http.js';
import { portalWorld, type PortalActor } from './portal.fixture.js';

const live = process.env.STORAGE_ENDPOINT === undefined ? it.skip : it;
let f: Awaited<ReturnType<typeof portalWorld>>;
let storage: BrandingStorage;
let white: Buffer;
beforeAll(async () => {
  f = await portalWorld();
  storage = new BrandingStorage(config);
  white = await realImage(600, 600, [255, 255, 255]);
});
afterAll(async () => {
  await f?.close();
});
// Fresh state for tenant A: no portal row, no tenant colour, no logo, an empty branding prefix.
beforeEach(async () => {
  if (process.env.STORAGE_ENDPOINT === undefined) return;
  await asOwnerTenant(f.ta, async (c) => {
    await c.query('DELETE FROM portal_settings');
    await c.query("UPDATE tenants SET settings = settings - 'brandColor' WHERE id = $1", [f.ta]);
  });
  await f.call('owner', 'DELETE', '/tenant/logo');
  await new BrandIconService(storage).sweep(f.ta, OLD());
});

const ok = (r: { status: number; text: string }) => {
  expect(r.status, r.text).toBe(200);
  return JSON.parse(r.text) as unknown;
};
const forbidden = (r: { status: number; text: string }) => {
  expect(r.status, r.text).toBe(403);
  expect(JSON.parse(r.text)).toMatchObject({ code: 'PERMISSION_DENIED' });
};
const stored = () =>
  withTenant(f.ta, async (tx) => {
    const [r] = await tx.select({ s: tenants.settings }).from(tenants).where(eq(tenants.id, f.ta));
    return r?.s as Record<string, unknown>;
  });
const versionOf = async () => (await stored()).logoIconVersion as string | undefined;
const attach = async (bytes: Uint8Array, actor: PortalActor = 'owner') =>
  ok(
    await f.call(actor, 'POST', '/tenant/logo', {
      key: await putUploadObject(config, storage, f.ta, bytes),
    }),
  );
const patch = (b: unknown, actor: PortalActor = 'owner') => f.call(actor, 'PATCH', '/tenant', b);
const portalBody = async (actor: PortalActor = 'owner') =>
  portalSettingsBodySchema
    .strip()
    .parse(
      portalSettingsViewSchema.parse(ok(await f.call(actor, 'GET', '/portal-settings'))).settings,
    );
const put = (b: unknown, actor: PortalActor = 'owner') =>
  f.call(actor, 'PUT', '/portal-settings', b);
const prefixOf = (version: string) => `tenants/${f.ta}/branding/icons/${version}/`;
/** Exactly the stored logo and the five icons of the stored version. */
const expectedKeys = async () => {
  const s = await stored();
  return [
    s.logoKey as string,
    ...BRAND_ICON_NAMES.map((n) => `${prefixOf(s.logoIconVersion as string)}${n}.png`),
  ].sort();
};
/** A logo that exists only as an object and a settings key, as before S23-01. */
const legacyLogo = async (bytes: Uint8Array) => {
  const key = storage.newLogoKey(f.ta);
  await putObject(config, storage, key, bytes);
  await withTenant(f.ta, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = settings || jsonb_build_object('logoKey', ${key}::text, 'logoContentType', 'image/png')`,
    ),
  );
  return key;
};

live('PATCH /tenant with a new colour renders a new set and removes the old one', async () => {
  await attach(white);
  const v1 = (await versionOf())!;
  ok(await patch({ brandColor: '#1f68bc' }));
  const v2 = (await versionOf())!;
  expect(v2).toMatch(/^[0-9a-f]{20}$/);
  expect(v2).not.toBe(v1);
  const all = await keys(storage, f.ta);
  expect(all).toEqual(await expectedKeys());
  expect(all.filter((k) => k.startsWith(prefixOf(v1)))).toEqual([]);
});

live(
  'PUT /portal-settings with a new colour does the same; the same colour again changes nothing',
  async () => {
    await attach(white);
    const v1 = (await versionOf())!;
    ok(await put({ ...(await portalBody()), primaryColor: '#7152b5' }));
    const v2 = (await versionOf())!;
    expect(v2).not.toBe(v1);
    const after = await keys(storage, f.ta);
    expect(after).toEqual(await expectedKeys());
    expect(after.filter((k) => k.startsWith(prefixOf(v1)))).toEqual([]);
    ok(await put({ ...(await portalBody()), primaryColor: '#7152b5' }));
    expect(await versionOf()).toBe(v2);
    expect(await keys(storage, f.ta)).toEqual(after);
  },
);

live('a refused colour change leaves the version and the objects alone', async () => {
  await attach(white);
  const v1 = await versionOf();
  const before = await keys(storage, f.ta);
  forbidden(await patch({ brandColor: '#7152b5' }, 'mgrA'));
  const grant = await f.setPermissions('sale', [{ permission: 'portal.settings', scope: 'all' }]);
  try {
    forbidden(await put({ ...(await portalBody('sale')), primaryColor: '#7152b5' }, 'sale'));
  } finally {
    await grant.revoke();
  }
  expect(await versionOf()).toBe(v1);
  expect(await keys(storage, f.ta)).toEqual(before);
});

live(
  'a legacy logo (no version) gets a set on a colour change; an unreadable one is left alone, still 200',
  async () => {
    const legacy = await legacyLogo(white);
    expect(await versionOf()).toBeUndefined();
    ok(await patch({ brandColor: '#1f68bc' }));
    expect(await versionOf()).toMatch(/^[0-9a-f]{20}$/);
    expect(await keys(storage, f.ta)).toEqual(await expectedKeys());
    expect((await stored()).logoKey).toBe(legacy);

    await f.call('owner', 'DELETE', '/tenant/logo');
    await new BrandIconService(storage).sweep(f.ta, OLD());
    const garbage = await legacyLogo(Buffer.from('not an image at all'));
    ok(await patch({ brandColor: '#7152b5' }));
    expect(await versionOf()).toBeUndefined();
    expect(await keys(storage, f.ta)).toEqual([garbage]);
  },
);
