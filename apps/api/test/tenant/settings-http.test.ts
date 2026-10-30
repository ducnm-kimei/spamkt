// PATCH /api/tenant (S1-12b) over HTTP (runtime wiring: no OTP channel) and through TenantService with
// an available fake channel: the four authorization cases, strict body, only changed keys audited, no-op
// writes, unrelated settings kept, atomic refusal of a mixed request, audit content.
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenants, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { LoginOtpSettingsService } from '../../src/modules/auth/login-otp-settings.service.js';
import { unavailableOtpChannel } from '../../src/modules/auth/otp-channel.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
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
  ownerB = await signedIn(tenantB, 'Chu B');
  for (const [tid, who, role] of [
    [tenantA, owner, 'owner'],
    [tenantA, sale, 'sale'],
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
      settings: { loginOtp: 'off', brandColor: 'blue' },
    });
    expect((await stored(tenantA)).settings).toMatchObject({ future: 'x', brandColor: 'blue' });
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
    { brandColor: '#123456' },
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
    expect(JSON.stringify(rows)).not.toMatch(/Spa Mới|blue/);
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
    );
  const actor = () => ({ tenantId: tenantA, userId: owner.userId });

  it('a mixed request is one transaction and one audit row, loginOtp written by the OTP service', async () => {
    const before = (await audits(tenantA)).length;
    const out = await svc().update(actor(), { name: 'Spa OTP', loginOtp: 'on' });
    expect(out.settings).toMatchObject({ loginOtp: 'on', brandColor: 'blue' });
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
      svc().update(actor(), { brandColor: 'violet' }),
    ]);
    expect(await stored(tenantA)).toMatchObject({
      name: 'Song song',
      settings: { brandColor: 'violet', future: 'x' },
    });
  });
});
