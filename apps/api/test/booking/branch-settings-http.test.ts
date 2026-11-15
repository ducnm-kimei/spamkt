// S4-05d (US-BKG-02; permissions.md §7.2 item 3, §7.3, §8; CLAUDE.md invariants 1, 2, 3, 8):
// /branches/:branchId/booking-settings over real HTTP. booking.settings over the branch (a
// manager of branch A on branch B, another tenant's, malformed ids: the same 404; Sale: 403).
// One version for settings + opening hours + closures; PUT replaces all three; one
// `branch.booking_settings_changed` audit row per change with ids and codes only.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { branchBookingSettingsSchema, type Permission } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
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

type Key = 'owner' | 'mgrA' | 'saleA' | 'settingsA' | 'ownerT2';
const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let A: string;
let B: string;
let actors: Record<Key, SignedIn>;
const hostOf: Record<string, string> = {};
const HOST = { a: `bs-${uuidv7()}.spa.localhost`, b: `bs-b-${uuidv7()}.spa.localhost` };

const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(server.port, method, `${key === 'ownerT2' ? HOST.b : HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const path = (branch: string) => `/branches/${branch}/booking-settings`;
const problemOf = (text: string) => {
  const b = json(text);
  delete b.requestId;
  return b;
};
const put = (key: Key, branch: string, body: Record<string, unknown>) =>
  call(key, 'PUT', path(branch), body);
const payload = (extra: Record<string, unknown> = {}) => ({
  version: 0,
  minLeadMinutes: 30,
  maxAdvanceDays: 30,
  slotStepMinutes: 30,
  openingHours: [
    { weekday: 1, opensAt: '08:00', closesAt: '12:00' },
    { weekday: 1, opensAt: '13:00', closesAt: '18:00' },
    { weekday: 6, opensAt: '09:00', closesAt: '15:00' },
  ],
  closures: [{ date: '2027-01-01', reason: `Tet ${MARKER}` }],
  ...extra,
});
const read = async (key: Key, branch: string) => {
  const reply = await call(key, 'GET', path(branch));
  expect(reply.status, reply.text).toBe(200);
  return branchBookingSettingsSchema.parse(json(reply.text));
};
const audits = (tenantId: string, branchId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown> }>(
      sql`SELECT after FROM audit_logs WHERE action = 'branch.booking_settings_changed'
        AND object_id = ${branchId}::uuid ORDER BY created_at, id`,
    );
    return rows;
  });
const newBranch = async () => {
  const id = uuidv7();
  await withTenant(ta, (tx) =>
    tx.insert(branches).values({ id, tenantId: ta, name: `S ${id.slice(-8)}` }),
  );
  return id;
};

beforeAll(async () => {
  [ta, tb] = [await createTestTenant(), await createTestTenant()];
  Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb });
  const keys: Key[] = ['owner', 'mgrA', 'saleA', 'settingsA', 'ownerT2'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys)
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, `Staff ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B] = [uuidv7(), uuidv7()];
  await withTenant(ta, (tx) =>
    tx.insert(branches).values([
      { id: A, tenantId: ta, name: 'Branch A' },
      { id: B, tenantId: ta, name: 'Branch B' },
    ]),
  );
  const roleId = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: ta, name: `Vai ${roleId}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId,
      permissionKey: 'booking.settings' satisfies Permission,
      scope: 'branch',
    });
    const ids = await seedSystemRoles(tx, ta);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrA', ids.manager, A],
      ['saleA', ids.sale, A],
      ['settingsA', roleId, A],
    ];
    for (const [key, role, branchId] of plan)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actors[key].userId, roleId: role, branchId });
  });
  await withTenant(tb, async (tx) => {
    const ids = await seedSystemRoles(tx, tb);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tb, userId: actors.ownerT2.userId, roleId: ids.owner, branchId: null });
  });
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hostOf[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('/branches/:branchId/booking-settings', () => {
  it('four cases: allowed, 403 without the permission, 404 outside the scope, 404 other tenant', async () => {
    for (const key of ['owner', 'mgrA', 'settingsA'] as const)
      expect(await read(key, A), key).toMatchObject({ branchId: A });
    expect((await put('mgrA', A, payload())).status).toBe(200);
    expect((await put('settingsA', A, payload({ version: 1 }))).status).toBe(200);
    expect((await put('owner', B, payload())).status).toBe(200);
    expect(codeOf(await call('saleA', 'GET', path(A)))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await put('saleA', A, payload({ version: 2 })))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await call('mgrA', 'GET', path(B)),
      await put('mgrA', B, payload({ version: 1 })),
      await call('settingsA', 'GET', path(B)),
      await put('settingsA', B, payload({ version: 1 })),
      await call('ownerT2', 'GET', path(A)),
      await put('ownerT2', A, payload({ version: 2 })),
      await call('owner', 'GET', path('not-a-uuid')),
      await call('owner', 'GET', path(uuidv7())),
      await put('owner', uuidv7(), payload()),
    ];
    for (const reply of misses) expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
    // Nothing leaked or written by the refused calls.
    expect((await read('owner', B)).version).toBe(1);
  });

  it('first GET returns the defaults with version 0; no autoApprove', async () => {
    const bid = await newBranch();
    const reply = await call('owner', 'GET', path(bid));
    expect(json(reply.text)).toEqual({
      branchId: bid,
      version: 0,
      minLeadMinutes: 60,
      maxAdvanceDays: 14,
      slotStepMinutes: 15,
      openingHours: [],
      closures: [],
    });
    expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('PUT version 0 creates (version 1); a second PUT version 0 is 409; the right version bumps', async () => {
    const bid = await newBranch();
    const first = await put('owner', bid, payload());
    expect(first.status, first.text).toBe(200);
    const saved = branchBookingSettingsSchema.parse(json(first.text));
    expect(saved).toMatchObject({ version: 1, minLeadMinutes: 30, slotStepMinutes: 30 });
    expect(saved.openingHours).toHaveLength(3);
    expect(saved.closures).toEqual([{ date: '2027-01-01', reason: `Tet ${MARKER}` }]);
    expect(codeOf(await put('owner', bid, payload()))).toBe('409 VERSION_CONFLICT');
    const next = await put(
      'owner',
      bid,
      payload({
        version: 1,
        openingHours: [{ weekday: 3, opensAt: '07:30', closesAt: '11:00' }],
        closures: [
          { date: '2027-01-01', reason: null },
          { date: '2027-02-10', reason: 'Nghi' },
        ],
      }),
    );
    expect(next.status, next.text).toBe(200);
    const got = await read('owner', bid);
    expect(got.version).toBe(2);
    expect(got.openingHours).toEqual([{ weekday: 3, opensAt: '07:30', closesAt: '11:00' }]);
    expect(got.closures).toEqual([
      { date: '2027-01-01', reason: null },
      { date: '2027-02-10', reason: 'Nghi' },
    ]);
    expect(codeOf(await put('owner', bid, payload({ version: 1 })))).toBe('409 VERSION_CONFLICT');
    expect((await read('owner', bid)).version).toBe(2);
  });

  it('two concurrent PUTs with version 0: exactly one 200 and one 409', async () => {
    const fresh = await newBranch();
    const first = await Promise.all([
      put('owner', fresh, payload({ minLeadMinutes: 10 })),
      put('owner', fresh, payload({ minLeadMinutes: 20 })),
    ]);
    expect(first.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await read('owner', fresh)).version).toBe(1);
  });

  it('rejects bad bodies with 400 and leaves nothing behind', async () => {
    const bid = await newBranch();
    const bad: Record<string, unknown>[] = [
      payload({
        openingHours: [
          { weekday: 2, opensAt: '08:00', closesAt: '09:00' },
          { weekday: 2, opensAt: '10:00', closesAt: '11:00' },
          { weekday: 2, opensAt: '12:00', closesAt: '13:00' },
        ],
      }),
      payload({
        openingHours: [
          { weekday: 2, opensAt: '08:00', closesAt: '10:00' },
          { weekday: 2, opensAt: '09:00', closesAt: '11:00' },
        ],
      }),
      payload({ autoApprove: true }),
      payload({
        closures: [
          { date: '2027-03-03', reason: null },
          { date: '2027-03-03', reason: 'x' },
        ],
      }),
      payload({ minLeadMinutes: 2 * 1440, maxAdvanceDays: 2 }),
      payload({ slotStepMinutes: 7 }),
      payload({ openingHours: [{ weekday: 1, opensAt: '12:00', closesAt: '08:00' }] }),
      { ...payload(), version: undefined },
    ];
    for (const body of bad) expect((await put('owner', bid, body)).status).toBe(400);
    expect((await read('owner', bid)).version).toBe(0);
    expect(await audits(ta, bid)).toHaveLength(0);
  });

  it('audits one row per change with group codes and counts, never a reason or date', async () => {
    const bid = await newBranch();
    await put('owner', bid, payload());
    // Unchanged replacement: 200, version kept, no audit row.
    const same = await put('owner', bid, payload({ version: 1 }));
    expect(branchBookingSettingsSchema.parse(json(same.text)).version).toBe(1);
    await put('owner', bid, payload({ version: 1, minLeadMinutes: 45, closures: [] }));
    await put('owner', bid, payload({ version: 99 })); // 409: no row
    const rows = await audits(ta, bid);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.after).toEqual({
      fieldCodes: [
        'min_lead_minutes',
        'max_advance_days',
        'slot_step_minutes',
        'opening_hours',
        'closures',
      ],
      closuresAdded: 1,
      closuresRemoved: 0,
    });
    expect(rows[1]!.after).toEqual({
      fieldCodes: ['min_lead_minutes', 'closures'],
      closuresAdded: 0,
      closuresRemoved: 1,
    });
    expect(JSON.stringify(rows)).not.toContain(MARKER);
    expect(JSON.stringify(rows)).not.toContain('2027-01-01');
    expect(logs.join('\n')).not.toContain(MARKER);
  });
});
