// PATCH /api/tenant (S1-12b) over HTTP (runtime wiring: no OTP channel) and through TenantService with
// an available fake channel: the four authorization cases, strict body, only changed keys audited, no-op
// writes, unrelated settings kept, atomic refusal of a mixed request, audit content.
import { contrastRatio, tenantSettingsUpdateRequestSchema } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenants, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { LoginOtpSettingsService } from '../../src/modules/auth/login-otp-settings.service.js';
import { unavailableOtpChannel } from '../../src/modules/auth/otp-channel.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { BrandIconService } from '../../src/modules/tenant/brand-icon.service.js';
import { TenantService } from '../../src/modules/tenant/tenant.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import { FakeOtpChannel } from '../support/fake-otp-channel.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { config } from '../support/session-http.js';

const HOST_A = 'set-a.spa.localhost';
const HOST_B = 'set-b.spa.localhost';
let server: Server;
let tenantA = '';
let tenantB = '';
let owner: Awaited<ReturnType<typeof signedIn>>;
let sale: Awaited<ReturnType<typeof signedIn>>;
let manager: Awaited<ReturnType<typeof signedIn>>;
let ownerB: Awaited<ReturnType<typeof signedIn>>;

const patch = (body: unknown, token?: string, host = HOST_A) =>
  send(server.port, 'PATCH', `${host}:${server.port}`, '/tenant', {
    body: JSON.stringify(body),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const stored = (tid: string) =>
  withTenant(tid, async (tx) => {
    const [r] = await tx
      .select({ name: tenants.name, settings: tenants.settings })
      .from(tenants)
      .where(eq(tenants.id, tid));
    return r as { name: string; settings: Record<string, unknown> };
  });
const audits = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT after::text AS j FROM audit_logs WHERE action = 'tenant.settings_changed' ORDER BY created_at, id`,
    );
    return (r.rows as { j: string }[]).map((x) => JSON.parse(x.j) as Record<string, unknown>);
  });

beforeAll(async () => {
  tenantA = await createTestTenant('Spa settings A');
  tenantB = await createTestTenant('Spa settings B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  owner = await signedIn(tenantA, 'Chu');
  sale = await signedIn(tenantA, 'Sale');
  manager = await signedIn(tenantA, 'Manager');
  ownerB = await signedIn(tenantB, 'Chu B');
  for (const [tid, who, role] of [
    [tenantA, owner, 'owner'],
    [tenantA, sale, 'sale'],
    [tenantA, manager, 'manager'],
    [tenantB, ownerB, 'owner'],
  ] as const) {
    await withTenant(tid, async (tx) => {
      const ids = await seedSystemRoles(tx, tid);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tid, userId: who.userId, branchId: null, roleId: ids[role] });
    });
  }
  await withTenant(tenantA, (tx) =>
    tx.execute(sql`UPDATE tenants SET settings = settings || '{"future":"x"}'`),
  );
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('PATCH /api/tenant authorization', () => {
  it('401 anonymous, 403 without tenant.settings (nothing written)', async () => {
    expect(codeOf(await patch({ name: 'X' }))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await patch({ name: 'X' }, sale.token))).toBe('403 PERMISSION_DENIED');
    expect((await stored(tenantA)).name).toBe('Spa settings A');
  });

  it('the owner changes the name and color; the other tenant and unrelated keys stay as they were', async () => {
    const reply = await patch({ name: '  Spa Mới  ', brandColor: 'blue' }, owner.token);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(json(reply.text)).toMatchObject({
      name: 'Spa Mới',
      settings: { loginOtp: 'off', brandColor: '#1f68bc' },
    });
    expect((await stored(tenantA)).settings).toMatchObject({ future: 'x', brandColor: '#1f68bc' });
    expect((await stored(tenantB)).name).toBe('Spa settings B');
  });

  it('another tenant: its token on this host is 401; on its own host it only changes itself', async () => {
    expect((await patch({ name: 'Hack' }, ownerB.token)).status).toBe(401);
    expect((await patch({ name: 'B moi' }, ownerB.token, HOST_B)).status).toBe(200);
    expect((await stored(tenantB)).name).toBe('B moi');
    expect((await stored(tenantA)).name).toBe('Spa Mới');
  });
});

describe('PATCH /api/tenant body', () => {
  it.each([
    {},
    { name: '   ' },
    { name: 'x'.repeat(121) },
    { brandColor: '#12345' },
    { brandColor: '#1234567' },
    { brandColor: '123456' },
    { brandColor: '#gggggg' },
    { brandColor: '' },
    { brandColor: null },
    { brandColor: 5 },
    { brandColor: 'purple' },
    { loginOtp: 'totp' },
    { slug: 'new-slug' },
    { status: 'active' },
    { tenantId: '00000000-0000-7000-8000-000000000000' },
    { settings: { loginOtp: 'on' } },
    { name: 'ok', domains: ['x.com'] },
  ])('400 for %j, nothing written', async (body) => {
    const before = await stored(tenantA);
    expect(codeOf(await patch(body, owner.token))).toBe('400 BAD_REQUEST');
    expect(await stored(tenantA)).toEqual(before);
  });

  it('accepts the 120-character boundary', async () => {
    expect((await patch({ name: 'y'.repeat(120) }, owner.token)).status).toBe(200);
    expect((await patch({ name: 'Spa Mới' }, owner.token)).status).toBe(200);
  });
});

describe('audit and no-op', () => {
  it('audits only the changed keys with markers, never the name or the color value', async () => {
    const rows = await audits(tenantA);
    const last = rows.at(-1) as { displayName?: string; settingKeys: string[] };
    expect(last.displayName).toBe('changed');
    expect(last.settingKeys).toEqual([]);
    const color = rows.find((r) => (r.settingKeys as string[]).includes('brand_color'));
    expect(color).toMatchObject({ displayName: 'changed', settingKeys: ['brand_color'] });
    expect(JSON.stringify(rows)).not.toMatch(/Spa Mới|blue|1f68bc/);
  });

  it('a request that changes nothing writes and audits nothing', async () => {
    const before = (await audits(tenantA)).length;
    const row = await stored(tenantA);
    const reply = await patch({ name: row.name, brandColor: 'blue', loginOtp: 'off' }, owner.token);
    expect(reply.status).toBe(200);
    expect((await audits(tenantA)).length).toBe(before);
    expect(await stored(tenantA)).toEqual(row);
  });

  it('turning OTP on over HTTP (no channel) is 409 and the mixed request applies nothing', async () => {
    const before = { rows: (await audits(tenantA)).length, tenant: await stored(tenantA) };
    const reply = await patch(
      { name: 'Khong ap dung', brandColor: 'red', loginOtp: 'on' },
      owner.token,
    );
    expect(codeOf(reply)).toBe('409 OTP_CHANNEL_UNAVAILABLE');
    expect(await stored(tenantA)).toEqual(before.tenant);
    expect((await audits(tenantA)).length).toBe(before.rows);
  });
});

describe('TenantService with an available OTP channel', () => {
  const svc = (channel = new FakeOtpChannel()) =>
    new TenantService(
      config,
      new LoginOtpSettingsService(channel, new AuditWriter()),
      new AuditWriter(),
      new BrandingStorage(config),
      new BrandIconService(new BrandingStorage(config)),
    );
  const actor = () => ({ tenantId: tenantA, userId: owner.userId });

  it('a mixed request is one transaction and one audit row, loginOtp written by the OTP service', async () => {
    const before = (await audits(tenantA)).length;
    const out = await svc().update(actor(), { name: 'Spa OTP', loginOtp: 'on' });
    expect(out.settings).toMatchObject({ loginOtp: 'on', brandColor: '#1f68bc' });
    const rows = await audits(tenantA);
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toMatchObject({
      displayName: 'changed',
      settingKeys: ['login_otp'],
      login_otp_from: 'off',
      login_otp_to: 'on',
    });
    expect((await stored(tenantA)).settings).toMatchObject({ future: 'x', loginOtp: 'on' });
  });

  it('turning OTP off, or repeating on while unavailable, is not refused; a failing audit rolls everything back', async () => {
    const down = new TenantService(
      config,
      new LoginOtpSettingsService(unavailableOtpChannel, new AuditWriter()),
      new AuditWriter(),
      new BrandingStorage(config),
      new BrandIconService(new BrandingStorage(config)),
    );
    await down.update(actor(), { loginOtp: 'on' }); // already on: no-op, no 409
    const failing = {
      record: () => Promise.reject(new Error('audit down')),
    } as unknown as AuditWriter;
    const broken = new TenantService(
      config,
      new LoginOtpSettingsService(new FakeOtpChannel(), failing),
      failing,
      new BrandingStorage(config),
      new BrandIconService(new BrandingStorage(config)),
    );
    const before = await stored(tenantA);
    await expect(broken.update(actor(), { name: 'Roll back', loginOtp: 'off' })).rejects.toThrow(
      'audit down',
    );
    expect(await stored(tenantA)).toEqual(before);
    const out = await down.update(actor(), { loginOtp: 'off' });
    expect(out.settings.loginOtp).toBe('off');
  });

  it('concurrent name and color updates both survive', async () => {
    await Promise.all([
      svc().update(actor(), { name: 'Song song' }),
      svc().update(actor(), tenantSettingsUpdateRequestSchema.parse({ brandColor: 'violet' })),
    ]);
    expect(await stored(tenantA)).toMatchObject({
      name: 'Song song',
      settings: { brandColor: '#7152b5', future: 'x' },
    });
  });
});

describe('tenant lock-screen privacy (S3-14c)', () => {
  const profile = (token: string, host = HOST_A) =>
    send(server.port, 'GET', `${host}:${server.port}`, '/tenant', {
      lines: [['authorization', `Bearer ${token}`]],
    });
  const seed = (settings: unknown) =>
    withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = ${JSON.stringify(settings)}::jsonb WHERE id = ${tenantA}`,
      ),
    );
  it('missing or malformed privacy already means true: no write and no audit', async () => {
    for (const settings of [{}, { push: 'garbage' }, { push: { privacyMode: 'false' } }]) {
      await seed(settings);
      const before = await stored(tenantA);
      const count = (await audits(tenantA)).length;
      const reply = await patch({ pushPrivacy: true }, owner.token);
      expect(reply.status).toBe(200);
      expect(json(reply.text).settings).toMatchObject({ pushPrivacy: true });
      expect(await stored(tenantA)).toEqual(before);
      expect((await audits(tenantA)).length).toBe(count);
    }
  });
  it('sale and manager cannot change privacy; any staff can read it', async () => {
    await seed({});
    const before = await stored(tenantA);
    const count = (await audits(tenantA)).length;
    for (const who of [sale, manager]) {
      expect(codeOf(await patch({ pushPrivacy: false }, who.token))).toBe('403 PERMISSION_DENIED');
      expect(json((await profile(who.token)).text).settings).toMatchObject({ pushPrivacy: true });
    }
    expect(await stored(tenantA)).toEqual(before);
    expect((await audits(tenantA)).length).toBe(count);
  });
  it('owner changes privacy, preserving sibling keys, with one before/after audit; other tenant stays private', async () => {
    await seed({ loginOtp: 'off', brandColor: 'blue', push: { other: 1 } });
    const n = (await audits(tenantA)).length;
    const reply = await patch({ pushPrivacy: false }, owner.token);
    expect(reply.status).toBe(200);
    expect(json(reply.text).settings).toMatchObject({ pushPrivacy: false });
    expect(json((await profile(sale.token)).text).settings).toMatchObject({ pushPrivacy: false });
    expect(json((await profile(ownerB.token, HOST_B)).text).settings).toMatchObject({
      pushPrivacy: true,
    });
    expect((await stored(tenantA)).settings).toEqual({
      loginOtp: 'off',
      brandColor: 'blue',
      push: { other: 1, privacyMode: false },
    });
    expect((await audits(tenantA)).slice(n)).toEqual([
      { settingKeys: ['push_privacy'], lockScreenPrivacy: false },
    ]);
    const rows = await withTenant(tenantA, (tx) =>
      tx.execute(sql`SELECT before, after FROM audit_logs
      WHERE action = 'tenant.settings_changed' AND after ? 'lockScreenPrivacy' ORDER BY created_at, id`),
    );
    expect(rows.rows).toEqual([
      {
        before: { lockScreenPrivacy: true },
        after: { settingKeys: ['push_privacy'], lockScreenPrivacy: false },
      },
    ]);
    const before = await stored(tenantA);
    expect((await patch({ pushPrivacy: false }, owner.token)).status).toBe(200);
    expect(await stored(tenantA)).toEqual(before);
    expect((await audits(tenantA)).length).toBe(n + 1);
  });
  it('one mixed name/color/privacy request is one audit, and merges all settings', async () => {
    const n = (await audits(tenantA)).length;
    const reply = await patch(
      { name: 'Mixed privacy', brandColor: 'red', pushPrivacy: true },
      owner.token,
    );
    expect(reply.status).toBe(200);
    expect((await stored(tenantA)).settings).toEqual({
      loginOtp: 'off',
      brandColor: '#af3c3a',
      push: { other: 1, privacyMode: true },
    });
    expect((await audits(tenantA)).slice(n)).toEqual([
      {
        displayName: 'changed',
        settingKeys: ['brand_color', 'push_privacy'],
        lockScreenPrivacy: true,
      },
    ]);
  });
  it('replaces a malformed push container when the effective value changes', async () => {
    await seed({ loginOtp: 'off', brandColor: 'blue', push: 'garbage' });
    expect((await patch({ pushPrivacy: false }, owner.token)).status).toBe(200);
    expect((await stored(tenantA)).settings).toEqual({
      loginOtp: 'off',
      brandColor: 'blue',
      push: { privacyMode: false },
    });
  });
  it.each([
    { pushPrivacy: 'false' },
    { pushPrivacy: null },
    { pushPrivacy: false, userId: 'injected' },
  ])('rejects invalid privacy body %j', async (body) => {
    const before = await stored(tenantA);
    expect(codeOf(await patch(body, owner.token))).toBe('400 BAD_REQUEST');
    expect(await stored(tenantA)).toEqual(before);
  });
});

describe('tenant SLA threshold (S3-16a)', () => {
  const profile = (token: string, host = HOST_A) =>
    send(server.port, 'GET', `${host}:${server.port}`, '/tenant', {
      lines: [['authorization', `Bearer ${token}`]],
    });
  const seed = (settings: unknown) =>
    withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = ${JSON.stringify(settings)}::jsonb WHERE id = ${tenantA}`,
      ),
    );
  const slaAudits = async () =>
    (
      await withTenant(tenantA, (tx) =>
        tx.execute(sql`SELECT before, after FROM audit_logs
          WHERE action = 'tenant.settings_changed' AND after->'settingKeys' ? 'sla_minutes'
          ORDER BY created_at, id`),
      )
    ).rows;
  it('defaults to 15; the owner changes it with one before/after audit, keeping sibling keys', async () => {
    await seed({ brandColor: 'blue', push: { privacyMode: false }, inbox: { other: 1 } });
    const n = (await slaAudits()).length;
    expect(json((await profile(owner.token)).text).settings).toMatchObject({ slaMinutes: 15 });
    const reply = await patch({ slaMinutes: 30 }, owner.token);
    expect(reply.status).toBe(200);
    expect(json(reply.text).settings).toMatchObject({ slaMinutes: 30 });
    expect((await stored(tenantA)).settings).toEqual({
      brandColor: 'blue',
      push: { privacyMode: false },
      inbox: { other: 1, slaMinutes: 30 },
    });
    expect((await slaAudits()).slice(n)).toEqual([
      {
        before: { slaMinutes: 15 },
        after: { settingKeys: ['sla_minutes'], slaMinutes: 30 },
      },
    ]);
    expect(json((await profile(ownerB.token, HOST_B)).text).settings).toMatchObject({
      slaMinutes: 15,
    });
  });
  it('null turns it off', async () => {
    await seed({});
    const reply = await patch({ slaMinutes: null }, owner.token);
    expect(reply.status).toBe(200);
    expect(json(reply.text).settings).toMatchObject({ slaMinutes: null });
    expect((await stored(tenantA)).settings).toEqual({ inbox: { slaMinutes: null } });
    expect((await patch({ slaMinutes: null }, owner.token)).status).toBe(200);
  });
  it('the effective default again writes and audits nothing', async () => {
    await seed({});
    const before = await stored(tenantA);
    const n = (await slaAudits()).length;
    expect((await patch({ slaMinutes: 15 }, owner.token)).status).toBe(200);
    expect(await stored(tenantA)).toEqual(before);
    expect((await slaAudits()).length).toBe(n);
  });
  it.each([4, 241, 30.5, '30'])('rejects %j and changes nothing', async (value) => {
    await seed({ inbox: { slaMinutes: 20 } });
    const before = await stored(tenantA);
    expect(codeOf(await patch({ slaMinutes: value }, owner.token))).toBe('400 BAD_REQUEST');
    expect(await stored(tenantA)).toEqual(before);
  });
  it('a manager without tenant.settings gets 403 and nothing changes', async () => {
    await seed({});
    const before = await stored(tenantA);
    expect(codeOf(await patch({ slaMinutes: 30 }, manager.token))).toBe('403 PERMISSION_DENIED');
    expect(await stored(tenantA)).toEqual(before);
  });
});

describe('tenant consent text version (S3-12b)', () => {
  const seed = (settings: unknown) =>
    withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = ${JSON.stringify(settings)}::jsonb WHERE id = ${tenantA}`,
      ),
    );
  const versionAudits = async () =>
    (
      await withTenant(tenantA, (tx) =>
        tx.execute(sql`SELECT before, after FROM audit_logs
          WHERE action = 'tenant.settings_changed' AND after->'settingKeys' ? 'consent_text_version'
          ORDER BY created_at, id`),
      )
    ).rows;
  const siblings = {
    brandColor: 'blue',
    logoKey: `tenants/${'0'.repeat(8)}/branding/logo`,
    logoContentType: 'image/png',
    push: { privacyMode: false },
    inbox: { slaMinutes: 30 },
    clinical: { other: 1 },
  };

  it('the owner sets it, then changes it, with before/after audits; repeating is a no-op', async () => {
    await seed(siblings);
    const n = (await versionAudits()).length;
    const first = await patch({ consentTextVersion: 'v1' }, owner.token);
    expect(first.status).toBe(200);
    expect(json(first.text).settings).toMatchObject({ consentTextVersion: 'v1', slaMinutes: 30 });
    expect((await stored(tenantA)).settings).toEqual({
      ...siblings,
      clinical: { other: 1, consentTextVersion: 'v1' },
    });
    const second = await patch({ consentTextVersion: 'v2' }, owner.token);
    expect(json(second.text).settings).toMatchObject({ consentTextVersion: 'v2' });
    expect((await versionAudits()).slice(n)).toEqual([
      { before: null, after: { settingKeys: ['consent_text_version'], consentTextVersion: 'v1' } },
      {
        before: { consentTextVersion: 'v1' },
        after: { settingKeys: ['consent_text_version'], consentTextVersion: 'v2' },
      },
    ]);
    const before = await stored(tenantA);
    const count = (await audits(tenantA)).length;
    expect((await patch({ consentTextVersion: 'v2' }, owner.token)).status).toBe(200);
    expect(await stored(tenantA)).toEqual(before);
    expect((await audits(tenantA)).length).toBe(count);
    expect((await stored(tenantA)).settings).toEqual({
      ...siblings,
      clinical: { other: 1, consentTextVersion: 'v2' },
    });
  });

  it('replaces a malformed clinical container when set', async () => {
    await seed({ clinical: 'garbage', inbox: { slaMinutes: 20 } });
    expect((await patch({ consentTextVersion: 'v1' }, owner.token)).status).toBe(200);
    expect((await stored(tenantA)).settings).toEqual({
      clinical: { consentTextVersion: 'v1' },
      inbox: { slaMinutes: 20 },
    });
  });

  it.each([null, 'v 1', '', 'a'.repeat(41), 1])(
    'rejects %j (cannot be cleared) and changes nothing',
    async (value) => {
      await seed({ clinical: { consentTextVersion: 'v1' } });
      const before = await stored(tenantA);
      const count = (await audits(tenantA)).length;
      expect(codeOf(await patch({ consentTextVersion: value }, owner.token))).toBe(
        '400 BAD_REQUEST',
      );
      expect(await stored(tenantA)).toEqual(before);
      expect((await audits(tenantA)).length).toBe(count);
    },
  );

  it('a manager or sale without tenant.settings gets 403 and nothing changes', async () => {
    await seed({});
    const before = await stored(tenantA);
    for (const who of [manager, sale]) {
      expect(codeOf(await patch({ consentTextVersion: 'v1' }, who.token))).toBe(
        '403 PERMISSION_DENIED',
      );
    }
    expect(await stored(tenantA)).toEqual(before);
  });
});

describe('brand colour contract (S21-05a)', () => {
  const seed = (settings: unknown) =>
    withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = ${JSON.stringify(settings)}::jsonb WHERE id = ${tenantA}`,
      ),
    );
  const colorOf = async () => (await stored(tenantA)).settings.brandColor;
  const colorAudits = async () =>
    (await audits(tenantA)).filter((r) => (r.settingKeys as string[]).includes('brand_color'));
  const ratioOk = (hex: string) => contrastRatio(hex, '#ffffff') >= 4.5;

  it('a legacy name or an upper-case hex is stored as lowercase hex', async () => {
    await seed({});
    const named = await patch({ brandColor: 'blue' }, owner.token);
    expect(named.status).toBe(200);
    expect(json(named.text)).toMatchObject({ settings: { brandColor: '#1f68bc' }, warnings: [] });
    expect(await colorOf()).toBe('#1f68bc');
    const hex = await patch({ brandColor: '#AA3366' }, owner.token);
    expect(json(hex.text)).toMatchObject({ settings: { brandColor: '#aa3366' }, warnings: [] });
    expect(await colorOf()).toBe('#aa3366');
  });

  it('the same colour again, as a name then as hex, is 200 with no write and no audit', async () => {
    await seed({});
    expect((await patch({ brandColor: 'blue' }, owner.token)).status).toBe(200);
    const n = (await colorAudits()).length;
    const before = await stored(tenantA);
    expect((await patch({ brandColor: 'blue' }, owner.token)).status).toBe(200);
    expect((await patch({ brandColor: '#1F68BC' }, owner.token)).status).toBe(200);
    expect((await colorAudits()).length).toBe(n);
    expect(await stored(tenantA)).toEqual(before);
  });

  it('a light colour is darkened to AA with a warning; sending the result back is clean', async () => {
    await seed({});
    const reply = await patch({ brandColor: '#ffcc00' }, owner.token);
    expect(reply.status).toBe(200);
    const body = json(reply.text) as { settings: { brandColor: string }; warnings: string[] };
    expect(body.warnings).toEqual(['BRAND_COLOR_DARKENED']);
    expect(body.settings.brandColor).not.toBe('#ffcc00');
    expect(ratioOk(body.settings.brandColor)).toBe(true);
    expect(await colorOf()).toBe(body.settings.brandColor);
    const n = (await colorAudits()).length;
    const again = await patch({ brandColor: body.settings.brandColor }, owner.token);
    expect(json(again.text)).toMatchObject({ warnings: [] });
    const light = await patch({ brandColor: '#ffcc00' }, owner.token);
    expect(json(light.text)).toMatchObject({
      warnings: ['BRAND_COLOR_DARKENED'],
      settings: { brandColor: body.settings.brandColor },
    });
    expect((await colorAudits()).length).toBe(n);
    const darkened = body.settings.brandColor.slice(1);
    expect(JSON.stringify(await audits(tenantA))).not.toMatch(
      new RegExp(`1f68bc|blue|${darkened}`, 'i'),
    );
  });

  it('a plain read has no warnings; stored legacy names and odd values read back safely', async () => {
    await seed({ brandColor: 'blue' });
    const read = (token: string) =>
      send(server.port, 'GET', `${HOST_A}:${server.port}`, '/tenant', {
        lines: [['authorization', `Bearer ${token}`]],
      });
    expect(json((await read(owner.token)).text)).toMatchObject({
      settings: { brandColor: '#1f68bc' },
      warnings: [],
    });
    expect(await colorOf()).toBe('blue');
  });

  it.each([['sale'], ['manager']] as const)(
    '%s (system role) is 403 and nothing is written',
    async (who) => {
      await seed({});
      const token = who === 'sale' ? sale.token : manager.token;
      const before = await stored(tenantA);
      expect(codeOf(await patch({ brandColor: 'blue' }, token))).toBe('403 PERMISSION_DENIED');
      expect(await stored(tenantA)).toEqual(before);
    },
  );

  it('owner B on host B changes only B; B token on host A is 401', async () => {
    await seed({});
    expect((await patch({ brandColor: 'pink' }, ownerB.token)).status).toBe(401);
    expect((await patch({ brandColor: 'pink' }, ownerB.token, HOST_B)).status).toBe(200);
    expect((await stored(tenantB)).settings.brandColor).toBe('#a53c75');
    expect(await colorOf()).toBeUndefined();
  });
});
