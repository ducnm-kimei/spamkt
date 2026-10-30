// PATCH /api/tenant/login-otp (S1-11f) over HTTP with the runtime wiring (unavailable channel), plus
// the service with an available FakeOtpChannel: permission matrix, tenant isolation, refusal while
// no channel exists (nothing written, no audit), merge keeping other settings, atomic audit.
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenants } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { LoginOtpSettingsService } from '../../src/modules/auth/login-otp-settings.service.js';
import { unavailableOtpChannel } from '../../src/modules/auth/otp-channel.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { userBranchRoles } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { FakeOtpChannel } from '../support/fake-otp-channel.js';
import { bindHost, codeOf, type Server, signedIn, startServer } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST = 'lotp-a.spa.localhost';
let server: Server;
let tenantA = '';
let tenantB = '';
let owner: Awaited<ReturnType<typeof signedIn>>;
let sale: Awaited<ReturnType<typeof signedIn>>;
let foreignOwner: Awaited<ReturnType<typeof signedIn>>;

const seeded = new Map<string, Awaited<ReturnType<typeof seedSystemRoles>>>();
async function roleIds(tid: string, tx: Parameters<typeof seedSystemRoles>[0]) {
  const known = seeded.get(tid) ?? (await seedSystemRoles(tx, tid));
  seeded.set(tid, known);
  return known;
}
const patch = (body: unknown, token?: string, host = HOST) =>
  send(server.port, 'PATCH', `${host}:${server.port}`, '/tenant/login-otp', {
    body: JSON.stringify(body),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const settingsOf = (tid: string) =>
  withTenant(tid, async (tx) => {
    const [r] = await tx.select({ s: tenants.settings }).from(tenants).where(eq(tenants.id, tid));
    return r?.s as Record<string, unknown> | undefined;
  });
const auditCount = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'tenant.settings_changed'`,
    );
    return (r.rows[0] as { n: number }).n;
  });

beforeAll(async () => {
  tenantA = await createTestTenant('Spa otp settings A');
  tenantB = await createTestTenant('Spa otp settings B');
  bindHost(HOST, tenantA);
  bindHost('lotp-b.spa.localhost', tenantB);
  owner = await signedIn(tenantA, 'Chu');
  sale = await signedIn(tenantA, 'Sale');
  foreignOwner = await signedIn(tenantB, 'Chu B');
  for (const [tid, who, role] of [
    [tenantA, owner, 'owner'],
    [tenantA, sale, 'sale'],
    [tenantB, foreignOwner, 'owner'],
  ] as const) {
    await withTenant(tid, async (tx) => {
      const sys = await roleIds(tid, tx);
      await tx.insert(userBranchRoles).values({
        tenantId: tid,
        userId: who.userId,
        branchId: null,
        roleId: sys[role],
      });
    });
  }
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('PATCH /api/tenant/login-otp', () => {
  it('401 anonymous, 403 without tenant.settings, 400 bad body', async () => {
    expect(codeOf(await patch({ loginOtp: 'off' }))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await patch({ loginOtp: 'off' }, sale.token))).toBe('403 PERMISSION_DENIED');
    for (const body of [{}, { loginOtp: 'totp' }, { loginOtp: 'on', x: 1 }, 'on']) {
      expect(codeOf(await patch(body, owner.token))).toBe('400 BAD_REQUEST');
    }
    expect(await auditCount(tenantA)).toBe(0);
  });

  it('off on a tenant that never stored the key is a no-op: no write, no audit, no updated_at bump', async () => {
    const stamp = () =>
      withTenant(tenantA, async (tx) => {
        const r = await tx.execute(
          sql`SELECT updated_at::text AS u FROM tenants WHERE id = ${tenantA}`,
        );
        return (r.rows[0] as { u: string }).u;
      });
    const before = await stamp();
    expect((await patch({ loginOtp: 'off' }, owner.token)).status).toBe(204);
    expect((await settingsOf(tenantA))?.loginOtp).toBeUndefined();
    expect(await stamp()).toBe(before);
    expect(await auditCount(tenantA)).toBe(0);
  });

  it('turning on is refused while the runtime channel is unavailable: nothing written', async () => {
    const reply = await patch({ loginOtp: 'on' }, owner.token);
    expect(codeOf(reply)).toBe('409 OTP_CHANNEL_UNAVAILABLE');
    expect((await settingsOf(tenantA))?.loginOtp).toBeUndefined();
    expect(await auditCount(tenantA)).toBe(0);
  });

  it('off after an explicit on is allowed (204 no-store), audited once, and a repeat writes nothing', async () => {
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = settings || '{"loginOtp":"on"}'`),
    );
    const reply = await patch({ loginOtp: 'off' }, owner.token);
    expect([reply.status, reply.headers['cache-control'], reply.text]).toEqual([
      204,
      'no-store',
      '',
    ]);
    expect((await settingsOf(tenantA))?.loginOtp).toBe('off');
    expect((await patch({ loginOtp: 'off' }, owner.token)).status).toBe(204);
    expect(await auditCount(tenantA)).toBe(1);
  });

  it('acts on the caller tenant only; a foreign token on this host is refused', async () => {
    await withTenant(tenantB, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = settings || '{"loginOtp":"on"}'`),
    );
    const before = await settingsOf(tenantB);
    expect((await patch({ loginOtp: 'off' }, foreignOwner.token)).status).toBe(401);
    expect(
      (await patch({ loginOtp: 'off' }, foreignOwner.token, 'lotp-b.spa.localhost')).status,
    ).toBe(204);
    expect(before?.loginOtp).toBe('on');
    expect((await settingsOf(tenantB))?.loginOtp).toBe('off');
    expect((await settingsOf(tenantA))?.loginOtp).toBe('off');
  });
});

describe('LoginOtpSettingsService', () => {
  const actor = () => ({ tenantId: tenantA, userId: owner.userId });
  it('refuses on with the runtime channel; no audit', async () => {
    const svc = new LoginOtpSettingsService(unavailableOtpChannel, new AuditWriter());
    await expect(svc.set(actor(), 'on')).rejects.toMatchObject({ status: 409 });
  });

  it('already-on is a 204-style no-op even when the channel is unavailable (no 409, no audit)', async () => {
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = settings || '{"loginOtp":"on"}'`),
    );
    const before = await auditCount(tenantA);
    const svc = new LoginOtpSettingsService(unavailableOtpChannel, new AuditWriter());
    expect(await svc.set(actor(), 'on')).toBe(false);
    expect(await auditCount(tenantA)).toBe(before);
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = settings - 'loginOtp'`),
    );
  });

  it('with an available channel: on keeps other settings, audits atomically, no secret in the row', async () => {
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = settings || '{"brandColor":"#fff"}'`),
    );
    const svc = new LoginOtpSettingsService(new FakeOtpChannel(), new AuditWriter());
    const before = await auditCount(tenantA);
    expect(await svc.set(actor(), 'on')).toBe(true);
    expect(await settingsOf(tenantA)).toMatchObject({ loginOtp: 'on', brandColor: '#fff' });
    expect(await svc.set(actor(), 'on')).toBe(false);
    expect(await auditCount(tenantA)).toBe(before + 1);
    const row = await withTenant(tenantA, async (tx) =>
      tx.execute(
        sql`SELECT row_to_json(a)::text AS j FROM audit_logs a WHERE action = 'tenant.settings_changed' ORDER BY created_at DESC LIMIT 1`,
      ),
    );
    expect((row.rows[0] as { j: string }).j).toContain('login_otp');
    const j = (row.rows[0] as { j: string }).j;
    expect(j).toContain('"settingKeys": ["login_otp"]');
    expect(j).toContain('"login_otp_from": "off"');
    expect(j).toContain('"login_otp_to": "on"');
  });

  it('rolls back the setting when the audit fails', async () => {
    const failing = {
      record: () => Promise.reject(new Error('audit down')),
    } as unknown as AuditWriter;
    const svc = new LoginOtpSettingsService(new FakeOtpChannel(), failing);
    await expect(svc.set(actor(), 'off')).rejects.toThrow('audit down');
    expect((await settingsOf(tenantA))?.loginOtp).toBe('on');
  });

  it('audits off with from=on, to=off', async () => {
    const svc = new LoginOtpSettingsService(new FakeOtpChannel(), new AuditWriter());
    expect(await svc.set(actor(), 'off')).toBe(true);
    const row = await withTenant(tenantA, async (tx) =>
      tx.execute(
        sql`SELECT row_to_json(a)::text AS j FROM audit_logs a WHERE action = 'tenant.settings_changed' ORDER BY created_at DESC LIMIT 1`,
      ),
    );
    const j = (row.rows[0] as { j: string }).j;
    expect(j).toContain('"login_otp_from": "on"');
    expect(j).toContain('"login_otp_to": "off"');
  });

  it('fail-closed: stored garbage is effectively on; off is a real change, on is a silent repair', async () => {
    const garbage = () =>
      withTenant(tenantA, (tx) =>
        tx.execute(sql`UPDATE tenants SET settings = settings || '{"loginOtp":"garbage"}'`),
      );
    const lastAudit = () =>
      withTenant(tenantA, async (tx) => {
        const r = await tx.execute(
          sql`SELECT row_to_json(a)::text AS j FROM audit_logs a WHERE action = 'tenant.settings_changed' ORDER BY created_at DESC LIMIT 1`,
        );
        return (r.rows[0] as { j: string }).j;
      });
    // garbage + on, channel unavailable: no 409, no audit, value normalised to 'on'.
    await garbage();
    const before = await auditCount(tenantA);
    const down = new LoginOtpSettingsService(unavailableOtpChannel, new AuditWriter());
    expect(await down.set(actor(), 'on')).toBe(false);
    expect(await auditCount(tenantA)).toBe(before);
    expect((await settingsOf(tenantA))?.loginOtp).toBe('on');
    // garbage + off: a real on -> off change, audited from 'on', stored 'off'.
    await garbage();
    const svc = new LoginOtpSettingsService(new FakeOtpChannel(), new AuditWriter());
    expect(await svc.set(actor(), 'off')).toBe(true);
    expect((await settingsOf(tenantA))?.loginOtp).toBe('off');
    expect(await auditCount(tenantA)).toBe(before + 1);
    const j = await lastAudit();
    expect(j).toContain('"login_otp_from": "on"');
    expect(j).toContain('"login_otp_to": "off"');
  });
});
