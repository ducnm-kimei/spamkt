// S3-14c: real HTTP and tenant transactions; no real push transport or external services.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NOTIFICATION_SETTINGS_DEFAULTS, notificationSettingsSchema } from '@spamkt/shared';
import { PushSettingsService } from '../../src/modules/push/push-settings.service.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }));
const HOST_A = 'push-settings-a.spa.localhost';
const HOST_B = 'push-settings-b.spa.localhost';
let server: Server;
let tenantA = '';
let tenantB = '';
let a: Awaited<ReturnType<typeof signedIn>>;
let b: Awaited<ReturnType<typeof signedIn>>;
let other: Awaited<ReturnType<typeof signedIn>>;
const changed = {
  pushEnabled: false,
  kindsDisabled: ['message', 'mention'],
  quietEnabled: true,
  quietStart: '22:00',
  quietEnd: '07:00',
};
const call = (method: 'GET' | 'PUT', token?: string, body?: unknown, host = HOST_A) =>
  send(server.port, method, `${host}:${server.port}`, '/push/settings', {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const stored = (tid: string, uid: string) =>
  withTenant(
    tid,
    async (tx) =>
      (await tx.execute(sql`SELECT * FROM user_notification_settings WHERE user_id = ${uid}`)).rows,
  );
const audits = () =>
  withTenant(
    tenantA,
    async (tx) =>
      (
        await tx.execute(sql`SELECT object_id, object_type, before, after FROM audit_logs
    WHERE action = 'notification_settings.changed' AND object_id = ${a.userId}
    ORDER BY created_at, id`)
      ).rows,
  );

beforeAll(async () => {
  tenantA = await createTestTenant('Push settings A');
  tenantB = await createTestTenant('Push settings B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  a = await signedIn(tenantA, 'A');
  b = await signedIn(tenantA, 'B');
  other = await signedIn(tenantB, 'Other');
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('personal notification settings', () => {
  it('401 without a token for both routes', async () => {
    expect(codeOf(await call('GET'))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await call('PUT', undefined, NOTIFICATION_SETTINGS_DEFAULTS))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
  });
  it('defaults without creating a row; PUT defaults is also a no-op', async () => {
    const reply = await call('GET', a.token);
    expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
    expect(notificationSettingsSchema.parse(json(reply.text))).toEqual(
      NOTIFICATION_SETTINGS_DEFAULTS,
    );
    expect((await call('PUT', a.token, NOTIFICATION_SETTINGS_DEFAULTS)).status).toBe(200);
    expect(await stored(tenantA, a.userId)).toEqual([]);
    expect(await audits()).toEqual([]);
  });
  it('stores an overnight window as custom, returns it and audits only changed codes', async () => {
    const reply = await call('PUT', a.token, changed);
    expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
    expect(notificationSettingsSchema.parse(json(reply.text))).toEqual(changed);
    expect(json((await call('GET', a.token)).text)).toEqual(changed);
    expect(await stored(tenantA, a.userId)).toEqual([
      expect.objectContaining({
        push_enabled: false,
        kinds_disabled: ['message', 'mention'],
        quiet_enabled: true,
        quiet_start: '22:00:00',
        quiet_end: '07:00:00',
        quiet_mode: 'custom',
      }),
    ]);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      object_id: a.userId,
      object_type: 'user',
      after: { settingKeys: ['push_enabled', 'kinds_disabled', 'quiet_hours'] },
    });
    expect(JSON.stringify(rows)).not.toMatch(/22:00|07:00|message|mention/);
  });
  it('same input or reordered kinds writes and audits nothing', async () => {
    const before = await stored(tenantA, a.userId);
    const rows = await audits();
    for (const input of [changed, { ...changed, kindsDisabled: ['mention', 'message'] }]) {
      expect(json((await call('PUT', a.token, input)).text)).toEqual(changed);
      expect(await stored(tenantA, a.userId)).toEqual(before);
      expect(await audits()).toEqual(rows);
    }
  });
  it('another user remains at defaults and its row stays absent', async () => {
    expect(json((await call('GET', b.token)).text)).toEqual(NOTIFICATION_SETTINGS_DEFAULTS);
    expect(await stored(tenantA, b.userId)).toEqual([]);
  });
  it('another tenant reads only its defaults', async () => {
    expect(json((await call('GET', other.token, undefined, HOST_B)).text)).toEqual(
      NOTIFICATION_SETTINGS_DEFAULTS,
    );
    expect(await stored(tenantB, other.userId)).toEqual([]);
    expect((await call('GET', a.token, undefined, HOST_B)).status).toBe(401);
  });
  it.each([
    { ...changed, quietEnd: null },
    { ...changed, quietStart: null },
    { ...changed, quietEnd: '22:00' },
    { ...changed, quietStart: '24:00' },
    { ...changed, userId: 'injected' },
    { ...changed, quietMode: 'shift' },
    { ...changed, sessionId: 'injected' },
    { ...changed, tenantId: 'injected' },
    { ...changed, kindsDisabled: ['message', 'message'] },
  ])('400 for invalid body %#, no write or audit', async (input) => {
    const before = await stored(tenantA, a.userId);
    const rows = await audits();
    expect(codeOf(await call('PUT', a.token, input))).toBe('400 BAD_REQUEST');
    expect(await stored(tenantA, a.userId)).toEqual(before);
    expect(await audits()).toEqual(rows);
  });
  it('keeps supplied times while disabled, and accepts clearing them', async () => {
    for (const input of [
      { ...changed, quietEnabled: false },
      { ...changed, quietEnabled: false, quietStart: null, quietEnd: null },
    ]) {
      const n = (await audits()).length;
      expect(json((await call('PUT', a.token, input)).text)).toEqual(input);
      expect((await audits()).slice(n)).toEqual([
        expect.objectContaining({ after: { settingKeys: ['quiet_hours'] } }),
      ]);
    }
  });
  it('a failing audit rolls the settings write back', async () => {
    const before = await stored(tenantA, a.userId);
    const failing = {
      record: () => Promise.reject(new Error('audit unavailable')),
    } as unknown as AuditWriter;
    await expect(
      new PushSettingsService(failing).put(
        { tenantId: tenantA, userId: a.userId, sessionId: a.sid },
        notificationSettingsSchema.parse(changed),
      ),
    ).rejects.toThrow('audit unavailable');
    expect(await stored(tenantA, a.userId)).toEqual(before);
  });
  it('serializes concurrent first PUTs so a duplicate change is audited once', async () => {
    const input = { ...NOTIFICATION_SETTINGS_DEFAULTS, pushEnabled: false };
    const replies = await Promise.all([call('PUT', b.token, input), call('PUT', b.token, input)]);
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    const rows = await withTenant(tenantA, (tx) =>
      tx.execute(
        sql`SELECT after FROM audit_logs WHERE action = 'notification_settings.changed' AND object_id = ${b.userId}`,
      ),
    );
    expect(rows.rows).toEqual([{ after: { settingKeys: ['push_enabled'] } }]);
  });
});
