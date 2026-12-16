import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  BOOKING_MESSAGE_KEYS,
  bookingSettingsObject,
  DEFAULT_BOOKING_TEMPLATES,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

let server: Server;
let ta: string;
let tb: string;
type Key = 'owner' | 'manager' | 'sale' | 'technician' | 'other';
const actors = {} as Record<Key, SignedIn>;
const hosts = { a: `booking-${uuidv7()}.spa.localhost`, b: `booking-${uuidv7()}.spa.localhost` };
const call = (key: Key, method: string, body?: unknown, path = '/tenant/booking') =>
  send(server.port, method, `${key === 'other' ? hosts.b : hosts.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const audits = () =>
  withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute<{ before: Record<string, unknown>; after: Record<string, unknown> }>(
          sql`SELECT before, after FROM audit_logs WHERE action = 'tenant.settings_changed' ORDER BY created_at, id`,
        )
      ).rows,
  );
beforeAll(async () => {
  ta = await createTestTenant();
  tb = await createTestTenant();
  for (const key of ['owner', 'manager', 'sale', 'technician', 'other'] as const)
    actors[key] = await signedIn(key === 'other' ? tb : ta, key);
  for (const tenantId of [ta, tb])
    await withTenant(tenantId, async (tx) => {
      const ids = await seedSystemRoles(tx, tenantId);
      const branchId = uuidv7();
      await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
      for (const key of (tenantId === ta
        ? ['owner', 'manager', 'sale', 'technician']
        : ['other']) as Key[])
        await tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: ids[key === 'other' ? 'owner' : key],
          branchId: key === 'owner' || key === 'other' ? null : branchId,
        });
    });
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => ((req.headers.host ?? '').startsWith(hosts.b) ? tb : ta),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});
it('four cases: allowed, missing permission, insufficient write scope, isolated tenant', async () => {
  expect(json((await call('owner', 'GET')).text).publicEnabled).toBe(false);
  expect((await call('manager', 'GET')).status).toBe(200);
  for (const key of ['sale', 'technician'] as const) {
    expect(codeOf(await call(key, 'GET'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call(key, 'PATCH', { publicEnabled: true }))).toBe('403 PERMISSION_DENIED');
  }
  expect(codeOf(await call('manager', 'PATCH', { publicEnabled: true }))).toBe(
    '403 PERMISSION_DENIED',
  );
  expect((await call('owner', 'PATCH', { consentTextVersion: 'initial-v1' })).status).toBe(200);
  const before = (await audits()).length;
  expect((await call('owner', 'PATCH', { publicEnabled: true })).status).toBe(200);
  const rows = await audits();
  expect(rows).toHaveLength(before + 1);
  expect(rows.at(-1)).toMatchObject({
    before: { publicEnabled: false },
    after: { publicEnabled: true, settingKeys: ['booking_public_enabled'] },
  });
  expect(json((await call('other', 'GET')).text).publicEnabled).toBe(false);
});
it('templates audit keys only, reject phones without writes, reset, repeated patch is a no-op', async () => {
  const text = 'Nội dung mẫu riêng tư {ten_khach}';
  expect((await call('owner', 'PATCH', { messageTemplates: { received: text } })).status).toBe(200);
  const before = await audits();
  expect(before.at(-1)?.after.templateKeys).toEqual(['received']);
  expect(JSON.stringify(before)).not.toContain(text);
  expect((await call('owner', 'PATCH', { messageTemplates: { received: text } })).status).toBe(200);
  expect(await audits()).toEqual(before);
  const bad = await call('owner', 'PATCH', { messageTemplates: { received: '090 123 4567' } });
  expect(codeOf(bad)).toBe('400 TEMPLATE_CONTAINS_PHONE');
  expect(bad.text).toContain('received');
  // The random requestId (hex) can contain "090" by chance: check the body without it, plus the number's tail.
  const shown = { ...(json(bad.text) as Record<string, unknown>), requestId: undefined };
  expect(JSON.stringify(shown)).not.toContain('090');
  expect(bad.text).not.toContain('123 4567');
  expect(await audits()).toEqual(before);
  expect(json((await call('owner', 'GET')).text).messageTemplates).toMatchObject({
    received: { text, isDefault: false },
  });
  const reset = await call('owner', 'PATCH', { messageTemplates: { received: null } });
  expect(json(reset.text).messageTemplates).toMatchObject({
    received: { text: DEFAULT_BOOKING_TEMPLATES.received, isDefault: true },
  });
});
it('defaults reminder toggles on, audits changes once, and isolates them by tenant', async () => {
  const defaults = await call('owner', 'GET');
  expect(defaults.status).toBe(200);
  const settings = json(defaults.text);
  expect(settings.reminders).toEqual({ reminder_24h: true, reminder_2h: true });
  expect(Object.keys(bookingSettingsObject(settings.messageTemplates)).sort()).toEqual(
    [...BOOKING_MESSAGE_KEYS].sort(),
  );

  const body = { reminders: { reminder_2h: false } };
  const before = await audits();
  expect(codeOf(await call('manager', 'PATCH', body))).toBe('403 PERMISSION_DENIED');
  expect(await audits()).toEqual(before);
  expect((await call('owner', 'PATCH', body)).status).toBe(200);
  expect(json((await call('owner', 'GET')).text).reminders).toEqual({
    reminder_24h: true,
    reminder_2h: false,
  });
  const rows = await audits();
  expect(rows).toHaveLength(before.length + 1);
  expect(rows.at(-1)).toEqual({
    before: { reminder_2h: true },
    after: { reminder_2h: false, settingKeys: ['booking_reminder_2h'] },
  });
  expect((await call('owner', 'PATCH', body)).status).toBe(200);
  expect(await audits()).toEqual(rows);
  expect(json((await call('other', 'GET')).text).reminders).toMatchObject({ reminder_2h: true });
});

it('audits reminder template keys only, rejects phones, and resets to the default', async () => {
  const text = 'Xin nhắc lịch lúc {gio_hen}';
  const custom = await call('owner', 'PATCH', { messageTemplates: { reminder_2h: text } });
  expect(custom.status).toBe(200);
  expect(json(custom.text).messageTemplates).toMatchObject({
    reminder_2h: { text, isDefault: false },
  });
  const before = await audits();
  expect(before.at(-1)?.after.templateKeys).toEqual(['reminder_2h']);
  expect(JSON.stringify(before)).not.toContain(text);
  const bad = await call('owner', 'PATCH', {
    messageTemplates: { reminder_24h: 'gọi 0901234567' },
  });
  expect(codeOf(bad)).toBe('400 TEMPLATE_CONTAINS_PHONE');
  expect(bad.text).not.toContain('0901234567');
  expect(await audits()).toEqual(before);
  const reset = await call('owner', 'PATCH', { messageTemplates: { reminder_2h: null } });
  expect(reset.status).toBe(200);
  expect(json(reset.text).messageTemplates).toMatchObject({
    reminder_2h: { text: DEFAULT_BOOKING_TEMPLATES.reminder_2h, isDefault: true },
  });
});
it('preserves other tenant settings and versions consent without exposing text', async () => {
  expect(
    (await call('owner', 'PATCH', { slaMinutes: 30, brandColor: 'teal' }, '/tenant')).status,
  ).toBe(200);
  expect(
    (await call('owner', 'PATCH', { publicEnabled: false, consentTextVersion: null })).status,
  ).toBe(200);
  expect(
    (await call('owner', 'PATCH', { consentTextVersion: 'booking-v1', publicEnabled: false }))
      .status,
  ).toBe(200);
  const versionAudit = (await audits()).at(-1)!;
  expect(versionAudit.after).toMatchObject({ consentTextVersion: 'booking-v1' });
  expect(versionAudit.before ?? {}).not.toHaveProperty('consentTextVersion');
  await withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ settings: Record<string, unknown> }>(
      sql`SELECT settings FROM tenants`,
    );
    expect(rows[0]?.settings).toMatchObject({
      brandColor: '#087970',
      inbox: { slaMinutes: 30 },
      booking: { consentTextVersion: 'booking-v1' },
    });
  });
  const count = (await audits()).length;
  for (const body of [
    {},
    { consentTextVersion: 'invalid label' },
    { messageTemplates: { confirmed: '{link}' } },
  ])
    expect((await call('owner', 'PATCH', body)).status).toBe(400);
  expect(await audits()).toHaveLength(count);
  expect((await call('owner', 'PATCH', { consentTextVersion: null })).status).toBe(200);
  expect((await audits()).at(-1)).toMatchObject({
    before: { consentTextVersion: 'booking-v1' },
    after: { consentTextVersion: null },
  });
});

it('requires a consent version when enabling and refuses clearing it while enabled', async () => {
  expect(
    (await call('owner', 'PATCH', { publicEnabled: false, consentTextVersion: null })).status,
  ).toBe(200);
  const before = await audits();
  for (const body of [{ publicEnabled: true }, { publicEnabled: true, consentTextVersion: null }]) {
    expect(codeOf(await call('owner', 'PATCH', body))).toBe('400 CONSENT_VERSION_REQUIRED');
  }
  expect(await audits()).toEqual(before);
  expect(
    (await call('owner', 'PATCH', { publicEnabled: true, consentTextVersion: 'v2' })).status,
  ).toBe(200);
  const enabled = await audits();
  expect(codeOf(await call('owner', 'PATCH', { consentTextVersion: null }))).toBe(
    '400 CONSENT_VERSION_REQUIRED',
  );
  expect(await audits()).toEqual(enabled);
  expect(json((await call('owner', 'GET')).text)).toMatchObject({
    publicEnabled: true,
    consentTextVersion: 'v2',
  });
  expect(codeOf(await call('owner', 'PATCH', { messageTemplates: {} }))).toBe('400 BAD_REQUEST');
  expect(
    (await call('owner', 'PATCH', { publicEnabled: false, consentTextVersion: null })).status,
  ).toBe(200);
});

it.each(['Xin\u0000chào', '\ud800'])(
  'rejects invalid template characters without writes',
  async (text) => {
    const settings = json((await call('owner', 'GET')).text);
    const before = await audits();
    const reply = await call('owner', 'PATCH', {
      messageTemplates: { received: text },
    });
    expect(codeOf(reply)).toBe('400 TEMPLATE_INVALID_CHARACTER');
    expect(reply.text).not.toContain('Xin');
    expect(await audits()).toEqual(before);
    expect(json((await call('owner', 'GET')).text)).toEqual(settings);
  },
);

it('overlapPolicy defaults to block, audits the key only, is a no-op when unchanged, and is isolated', async () => {
  const policy = async (key: Key) => json((await call(key, 'GET')).text).overlapPolicy;
  expect(await policy('owner')).toBe('block');
  const before = await audits();

  expect(codeOf(await call('manager', 'PATCH', { overlapPolicy: 'staff_override' }))).toBe(
    '403 PERMISSION_DENIED',
  );
  expect((await call('manager', 'GET')).status).toBe(200);
  expect(await policy('manager')).toBe('block');
  for (const key of ['sale', 'technician'] as const) {
    expect(codeOf(await call(key, 'GET'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call(key, 'PATCH', { overlapPolicy: 'staff_override' }))).toBe(
      '403 PERMISSION_DENIED',
    );
  }
  for (const value of ['allow', true, null]) {
    expect(codeOf(await call('owner', 'PATCH', { overlapPolicy: value }))).toBe('400 BAD_REQUEST');
  }
  expect(await audits()).toEqual(before);

  expect((await call('owner', 'PATCH', { overlapPolicy: 'staff_override' })).status).toBe(200);
  expect(await policy('owner')).toBe('staff_override');
  const changed = await audits();
  expect(changed).toHaveLength(before.length + 1);
  expect(changed.at(-1)?.after).toEqual({ settingKeys: ['booking_overlap_policy'] });
  expect(JSON.stringify(changed.at(-1))).not.toContain('staff_override');

  expect((await call('owner', 'PATCH', { overlapPolicy: 'staff_override' })).status).toBe(200);
  expect(await audits()).toHaveLength(before.length + 1);
  expect(await policy('other')).toBe('block');
  expect((await call('other', 'PATCH', { overlapPolicy: 'block' })).status).toBe(200);
  expect(await policy('owner')).toBe('staff_override');

  expect((await call('owner', 'PATCH', { overlapPolicy: 'block' })).status).toBe(200);
  expect(await policy('owner')).toBe('block');
  expect(await audits()).toHaveLength(before.length + 2);
});

it('startMode defaults to step, audits the key only, is a no-op when unchanged, and is isolated', async () => {
  const mode = async (key: Key) => json((await call(key, 'GET')).text).startMode;
  expect(await mode('owner')).toBe('step');
  const before = await audits();

  expect(codeOf(await call('manager', 'PATCH', { startMode: 'exact' }))).toBe(
    '403 PERMISSION_DENIED',
  );
  expect((await call('manager', 'GET')).status).toBe(200);
  expect(await mode('manager')).toBe('step');
  for (const key of ['sale', 'technician'] as const) {
    expect(codeOf(await call(key, 'GET'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call(key, 'PATCH', { startMode: 'exact' }))).toBe('403 PERMISSION_DENIED');
  }
  for (const value of ['any', true, null, 'EXACT', '']) {
    expect(codeOf(await call('owner', 'PATCH', { startMode: value }))).toBe('400 BAD_REQUEST');
  }
  expect(await audits()).toEqual(before);

  expect((await call('owner', 'PATCH', { startMode: 'exact' })).status).toBe(200);
  expect(await mode('owner')).toBe('exact');
  const changed = await audits();
  expect(changed).toHaveLength(before.length + 1);
  expect(changed.at(-1)?.after).toEqual({ settingKeys: ['booking_start_mode'] });
  expect(JSON.stringify(changed.at(-1))).not.toContain('exact');

  expect((await call('owner', 'PATCH', { startMode: 'exact' })).status).toBe(200);
  expect(await audits()).toHaveLength(before.length + 1);
  expect(await mode('other')).toBe('step');
  expect((await call('other', 'PATCH', { startMode: 'step' })).status).toBe(200);
  expect(await mode('owner')).toBe('exact');

  // Both keys in one PATCH: one audit row listing both keys.
  expect(
    (await call('owner', 'PATCH', { startMode: 'step', overlapPolicy: 'staff_override' })).status,
  ).toBe(200);
  const both = await audits();
  expect(both).toHaveLength(before.length + 2);
  expect(both.at(-1)?.after).toEqual({
    settingKeys: ['booking_overlap_policy', 'booking_start_mode'],
  });

  // A startMode-only PATCH keeps the stored overlapPolicy.
  expect((await call('owner', 'PATCH', { startMode: 'exact' })).status).toBe(200);
  const kept = json((await call('owner', 'GET')).text);
  expect(kept.startMode).toBe('exact');
  expect(kept.overlapPolicy).toBe('staff_override');

  expect((await call('owner', 'PATCH', { startMode: 'step', overlapPolicy: 'block' })).status).toBe(
    200,
  );
  const restored = json((await call('owner', 'GET')).text);
  expect(restored.startMode).toBe('step');
  expect(restored.overlapPolicy).toBe('block');
});
