// PATCH /api/users/:id (S1-13g) over HTTP: the four authorization cases, complete-account rule,
// owner target, self edit, identifier uniqueness (+ race), no-op, audit content, cross-tenant,
// invited and disabled targets, degraded read-back.
import { staffSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { StaffProfileService } from '../../src/modules/user/staff-profile.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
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

const HOST = 'sp-a.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tid: string;
let b1: string;
let b2: string;
let sys: Awaited<ReturnType<typeof seedSystemRoles>>;
let owner: Who;
let mgr: Who;
let sale: Who;
let foreign: { id: string; owner: Who };
let seq = 0;

async function staff(
  status: 'active' | 'invited' | 'disabled',
  at: { branchId: string | null; roleId: string }[],
  tenant = tid,
) {
  const id = uuidv7();
  const n = ++seq;
  await withTenant(tenant, async (tx) => {
    await tx.insert(users).values({
      id,
      tenantId: tenant,
      fullName: `Nhan vien ${n}`,
      phoneE164: `+84988${String(100000 + n)}`,
      email: `sp${n}-${id.slice(-8)}@spa.vn`,
      status,
      ...(status === 'disabled' ? { disabledAt: new Date() } : {}),
    });
    if (at.length > 0) {
      await tx
        .insert(userBranchRoles)
        .values(at.map((a) => ({ tenantId: tenant, userId: id, ...a })));
    }
  });
  return id;
}
const patch = (id: string, payload: unknown, token?: string) =>
  send(server.port, 'PATCH', `${HOST}:${server.port}`, `/users/${id}`, {
    body: JSON.stringify(payload),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const row = (id: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT full_name, phone_e164, email, status, updated_at FROM users WHERE id = ${id}`,
    );
    return r.rows[0] as Record<string, unknown>;
  });
const audits = (id: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT action, after FROM audit_logs WHERE object_id = ${id} ORDER BY action`,
    );
    return r.rows as { action: string; after: unknown }[];
  });

beforeAll(async () => {
  tid = await createTestTenant('Spa staff profile A');
  bindHost(HOST, tid);
  [owner, mgr, sale] = (await Promise.all(
    ['Chu', 'Quan ly', 'Le tan'].map((n) => signedIn(tid, n)),
  )) as [Who, Who, Who];
  [b1, b2] = [uuidv7(), uuidv7()];
  sys = await withTenant(tid, async (tx) => {
    const s = await seedSystemRoles(tx, tid);
    await tx.insert(branches).values([
      { id: b1, tenantId: tid, name: 'CS1' },
      { id: b2, tenantId: tid, name: 'CS2' },
    ]);
    await tx.insert(userBranchRoles).values([
      { tenantId: tid, userId: owner.userId, branchId: null, roleId: s.owner },
      { tenantId: tid, userId: mgr.userId, branchId: b1, roleId: s.manager },
      { tenantId: tid, userId: sale.userId, branchId: b1, roleId: s.sale },
    ]);
    return s;
  });
  const fid = await createTestTenant('Spa staff profile F');
  foreign = { id: fid, owner: await signedIn(fid, 'Chu F') };
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('PATCH /api/users/:id', () => {
  it('four cases: 401, 403, 200 in scope, 400 on a bad body', async () => {
    const t = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    expect(codeOf(await patch(t, { fullName: 'X' }))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await patch(t, { fullName: 'X' }, sale.token))).toBe('403 PERMISSION_DENIED');
    const ok = await patch(t, { fullName: '  Ten moi  ' }, mgr.token);
    expect(ok.status).toBe(200);
    expect(staffSchema.parse(json(ok.text))).toMatchObject({ id: t, fullName: 'Ten moi' });
    for (const bad of [
      {},
      { status: 'disabled' },
      { tenantId: tid },
      { roles: [] },
      { fullName: ' ' },
      { phone: 'abc' },
    ]) {
      expect(codeOf(await patch(t, bad, mgr.token))).toBe('400 BAD_REQUEST');
    }
    expect(codeOf(await patch('nope', { fullName: 'X' }, mgr.token))).toBe('400 BAD_REQUEST');
  });

  it('complete-account rule: partial coverage 404 (before 403), full coverage ok, all scope ok', async () => {
    const both = await staff('active', [
      { branchId: b1, roleId: sys.sale },
      { branchId: b2, roleId: sys.sale },
    ]);
    const chain = await staff('active', [{ branchId: null, roleId: sys.sale }]);
    const none = await staff('active', []);
    const only2 = await staff('active', [{ branchId: b2, roleId: sys.sale }]);
    for (const id of [both, chain, none, only2, uuidv7()]) {
      expect(codeOf(await patch(id, { fullName: 'X' }, mgr.token))).toBe('404 NOT_FOUND');
    }
    expect((await row(both)).full_name).not.toBe('X');
    expect((await patch(both, { fullName: 'Owner edit' }, owner.token)).status).toBe(200);
    expect((await patch(none, { fullName: 'Owner edit' }, owner.token)).status).toBe(200);
  });

  it('owner target: a manager gets 404 (chain-wide, not covered); a peer manager is allowed', async () => {
    expect(codeOf(await patch(owner.userId, { fullName: 'X' }, mgr.token))).toBe('404 NOT_FOUND');
    const stronger = await staff('active', [{ branchId: b1, roleId: sys.manager }]);
    // A same-level manager target is allowed (not stronger than the editor).
    expect((await patch(stronger, { fullName: 'Peer' }, mgr.token)).status).toBe(200);
    const exportRole = uuidv7();
    await withTenant(tid, async (tx) => {
      await tx.insert(roles).values({ id: exportRole, tenantId: tid, name: 'Xuat' });
      await tx.insert(rolePermissions).values({
        tenantId: tid,
        roleId: exportRole,
        permissionKey: 'customer.export',
        scope: 'branch',
      });
    });
    const beyond = await staff('active', [{ branchId: b1, roleId: exportRole }]);
    expect(codeOf(await patch(beyond, { fullName: 'X' }, mgr.token))).toBe('403 ROLE_ESCALATION');
  });

  it('self edit is allowed; cross-tenant target is a 404', async () => {
    expect((await patch(mgr.userId, { fullName: 'Chinh toi' }, mgr.token)).status).toBe(200);
    const other = await staff('active', [], foreign.id);
    expect(codeOf(await patch(other, { fullName: 'X' }, owner.token))).toBe('404 NOT_FOUND');
  });

  it('identifiers: normalized, clearable while one remains, 409 when taken, same value is a no-op', async () => {
    const t = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    const o = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    const { email: oEmail } = (await row(o)) as { email: string };
    expect((await patch(t, { phone: '0912 345 678' }, mgr.token)).status).toBe(200);
    expect((await row(t)).phone_e164).toBe('+84912345678');
    expect((await patch(t, { email: oEmail.toUpperCase() }, mgr.token)).status).toBe(409);
    expect(codeOf(await patch(t, { email: oEmail }, mgr.token))).toBe('409 USER_IDENTIFIER_TAKEN');
    expect((await patch(t, { phone: '0912345678' }, mgr.token)).status).toBe(200); // no-op
    expect((await patch(t, { email: null }, mgr.token)).status).toBe(200);
    expect(codeOf(await patch(t, { phone: null }, mgr.token))).toBe('400 BAD_REQUEST');
    expect((await row(t)).email).toBeNull();
    // A disabled target may take an identifier of a non-disabled user (partial unique index).
    const d = await staff('disabled', [{ branchId: b1, roleId: sys.sale }]);
    expect((await patch(d, { email: oEmail }, mgr.token)).status).toBe(200);
  });

  it('identifier race: one winner, one USER_IDENTIFIER_TAKEN', async () => {
    const [x, y] = [
      await staff('active', [{ branchId: b1, roleId: sys.sale }]),
      await staff('active', [{ branchId: b1, roleId: sys.sale }]),
    ];
    const email = `race-${uuidv7().slice(-8)}@spa.vn`;
    const out = await Promise.all([
      patch(x, { email }, mgr.token),
      patch(y, { email }, owner.token),
    ]);
    expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = out.find((r) => r.status === 409)!;
    expect(codeOf(loser)).toBe('409 USER_IDENTIFIER_TAKEN');
  });

  it('audit: field names only; no-op writes nothing and keeps updated_at; invited target works', async () => {
    const t = await staff('invited', [{ branchId: b1, roleId: sys.sale }]);
    const before = await row(t);
    expect((await patch(t, { fullName: before.full_name }, mgr.token)).status).toBe(200);
    expect(await audits(t)).toEqual([]);
    expect((await row(t)).updated_at).toEqual(before.updated_at);
    const email = `aud-${uuidv7().slice(-8)}@spa.vn`;
    expect(
      (await patch(t, { fullName: 'Ten Audit', phone: '0933 111 222', email }, mgr.token)).status,
    ).toBe(200);
    const log = await audits(t);
    expect(log).toEqual([
      { action: 'user.identifier_changed', after: { fields: ['phone', 'email'] } },
      { action: 'user.updated', after: { fields: ['full_name'] } },
    ]);
    expect(JSON.stringify(log)).not.toContain('Audit');
    expect(JSON.stringify(log)).not.toContain('933');
    expect((await patch(t, { phone: '0933 111 223' }, mgr.token)).status).toBe(200);
    expect((await audits(t)).map((a) => a.action)).toEqual([
      'user.identifier_changed',
      'user.identifier_changed',
      'user.updated',
    ]);
  });

  it('a failing read-back still answers 200 from the stored row', async () => {
    const t = await staff('active', [{ branchId: b1, roleId: sys.sale }]);
    const spy = vi
      .spyOn(server.app.get(StaffProfileService), 'readUpdated')
      .mockRejectedValue(new Error('x'));
    try {
      const r = await patch(t, { fullName: 'Degraded' }, mgr.token);
      expect(r.status).toBe(200);
      expect(staffSchema.parse(json(r.text))).toMatchObject({
        id: t,
        fullName: 'Degraded',
        status: 'active',
      });
    } finally {
      spy.mockRestore();
    }
    expect((await row(t)).full_name).toBe('Degraded');
  });
});
