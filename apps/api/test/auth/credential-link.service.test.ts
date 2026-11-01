// Credential-link issuance (S1-10c) as spa_app under RLS: the four authorization cases per purpose
// plus ROLE_ESCALATION, status rules (activation only invited, reset only active, disabled never),
// replacement under a real two-connection race, issuance and audit rolling back together, and no
// token, link or digest in the audit rows or outbox payloads.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  type CredentialLinkActor,
  CredentialLinkService,
  issueCredentialLink,
} from '../../src/modules/auth/credential-link.service.js';
import { credentialTokenDigest } from '../../src/modules/auth/credential-token.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

afterAll(closeDatabase);

const writer = new AuditWriter();
const service = new CredentialLinkService(writer);
const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

const STATUS: Record<string, 'invited' | 'active' | 'disabled'> = {
  invited: 'invited',
  disabled: 'disabled',
};
const KEYS = [
  'mgr',
  'sale',
  'plain',
  'far',
  'strong',
  'invited',
  'disabled',
  'owner',
  'offDuty',
  'chain',
];
async function fixture() {
  const tenantId = await createProvisionedTenantId('Spa credential link');
  const [b1, b2] = [uuidv7(), uuidv7()];
  const ids = Object.fromEntries(KEYS.map((k) => [k, uuidv7()])) as Record<string, string>;
  await withTenant(tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'CS1' },
      { id: b2, tenantId, name: 'CS2' },
    ]);
    const strongRole = uuidv7();
    await tx.insert(roles).values({ id: strongRole, tenantId, name: 'Mạnh' });
    const wideRole = uuidv7();
    await tx.insert(roles).values({ id: wideRole, tenantId, name: 'Rộng' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: wideRole, permissionKey: 'user.manage', scope: 'all' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: strongRole, permissionKey: 'chat.view', scope: 'all' });
    for (const [k, id] of Object.entries(ids)) {
      const st = STATUS[k] ?? 'active';
      await tx.insert(users).values({
        id,
        tenantId,
        fullName: k,
        email: `${id}@spa.vn`,
        status: k === 'offDuty' ? 'disabled' : st,
        ...(st === 'disabled' || k === 'offDuty' ? { disabledAt: new Date() } : {}),
      });
    }
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: ids.mgr!, branchId: b1, roleId: sys.manager },
      { tenantId, userId: ids.sale!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.plain!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.invited!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.disabled!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.far!, branchId: b2, roleId: sys.sale },
      { tenantId, userId: ids.owner!, branchId: null, roleId: sys.owner },
      { tenantId, userId: ids.chain!, branchId: null, roleId: wideRole },
      { tenantId, userId: ids.offDuty!, branchId: b1, roleId: sys.manager },
      { tenantId, userId: ids.strong!, branchId: b1, roleId: strongRole },
    ]);
  });
  const actor = (k: string): CredentialLinkActor => ({ tenantId, userId: ids[k]! });
  return { tenantId, ids, actor };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

// The provisioned tenant's own invited owner (and its activation token) are not the subject here.
const PROVISIONED_OWNER_NAME = 'Chủ spa';
const tokenRows = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      purpose: string;
      live: boolean;
      ttl: number;
      created_by: string | null;
      token_hash: Buffer;
    }>(sql`SELECT purpose, consumed_at IS NULL AS live, created_by, token_hash,
        extract(epoch FROM expires_at - created_at)::int AS ttl
        FROM user_credential_tokens
        WHERE user_id NOT IN (SELECT id FROM users WHERE full_name = ${PROVISIONED_OWNER_NAME})
        ORDER BY created_at, id`);
    return rows;
  });
const auditCount = (tenantId: string, action: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = ${action}`,
    );
    return rows[0]!.n;
  });
const userStatus = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ s: string }>(
      sql`SELECT status AS s FROM users WHERE id = ${id}`,
    );
    return rows[0]?.s;
  });

describe('issuance', () => {
  it('activation: invited user, 72 h, digest only, audited with the manager as actor', async () => {
    const f = await fixture();
    const out = await service.activation(f.actor('mgr'), f.ids.invited!);
    const rows = await tokenRows(f.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: 'activation', live: true, ttl: 72 * 3600 });
    expect(rows[0]!.created_by).toBe(f.ids.mgr);
    expect(rows[0]!.token_hash.equals(credentialTokenDigest(out.token))).toBe(true);
    expect(out.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await auditCount(f.tenantId, 'user.activation_link_created')).toBe(1);
    expect(await userStatus(f.tenantId, f.ids.invited!)).toBe('invited');
  });

  it('password reset: active user, 1 h, status unchanged', async () => {
    const f = await fixture();
    await service.passwordReset(f.actor('mgr'), f.ids.sale!);
    expect((await tokenRows(f.tenantId))[0]).toMatchObject({
      purpose: 'password_reset',
      ttl: 3600,
    });
    expect(await auditCount(f.tenantId, 'user.password_reset_link_created')).toBe(1);
    expect(await userStatus(f.tenantId, f.ids.sale!)).toBe('active');
  });

  it('status rules: activation only invited, reset only active, disabled never; nothing written', async () => {
    const f = await fixture();
    const a = f.actor('mgr');
    const conflict = '409 CREDENTIAL_LINK_STATE_CONFLICT';
    expect(await status(service.activation(a, f.ids.sale!))).toBe(conflict);
    expect(await status(service.activation(a, f.ids.disabled!))).toBe(conflict);
    expect(await status(service.passwordReset(a, f.ids.invited!))).toBe(conflict);
    expect(await status(service.passwordReset(a, f.ids.disabled!))).toBe(conflict);
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
    expect(await auditCount(f.tenantId, 'user.activation_link_created')).toBe(0);
    expect(await auditCount(f.tenantId, 'user.password_reset_link_created')).toBe(0);
    expect(await status(service.passwordReset(a, 'nope'))).toBe('404 NOT_FOUND');
  });

  it('a new link retires its predecessor: one live token per purpose', async () => {
    const f = await fixture();
    const first = await service.activation(f.actor('mgr'), f.ids.invited!);
    const second = await service.activation(f.actor('mgr'), f.ids.invited!);
    expect(second.token).not.toBe(first.token);
    const rows = await tokenRows(f.tenantId);
    expect(rows.filter((r) => r.live)).toHaveLength(1);
    expect(rows.find((r) => r.live)!.token_hash.equals(credentialTokenDigest(second.token))).toBe(
      true,
    );
  });

  it('a second issuance blocks on the held first transaction, then replaces its link', async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    let firstToken = '';
    const first = withTenant(f.tenantId, async (tx) => {
      const out = await issueCredentialLink(tx, writer, {
        tenantId: f.tenantId,
        actorUserId: f.ids.mgr!,
        userId: f.ids.invited!,
        purpose: 'activation',
      });
      firstToken = out.token;
      held();
      await gate; // transaction stays open, holding the user row lock
    });
    await holding;
    let secondDone = false;
    const second = service.activation(f.actor('mgr'), f.ids.invited!).then((o) => {
      secondDone = true;
      return o;
    });
    // The second transaction is observably waiting on a lock, not merely slow.
    let waiting = 0;
    for (let i = 0; i < 100 && waiting === 0; i++) {
      waiting = await withTenant(f.tenantId, async (tx) => {
        const { rows } = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM pg_stat_activity
               WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return rows[0]!.n;
      });
      if (waiting === 0) await new Promise((r) => setTimeout(r, 50));
    }
    expect(waiting).toBeGreaterThan(0);
    expect(secondDone).toBe(false);
    release();
    await first;
    const out = await second;
    expect(out.token).not.toBe(firstToken);
    const live = (await tokenRows(f.tenantId)).filter((r) => r.live);
    expect(live).toHaveLength(1);
    expect(live[0]!.token_hash.equals(credentialTokenDigest(out.token))).toBe(true);
    expect(await auditCount(f.tenantId, 'user.activation_link_created')).toBe(2);
  });
});

describe.each([
  [
    'activation',
    'invited',
    (s: CredentialLinkService, a: CredentialLinkActor, id: string) => s.activation(a, id),
  ],
  [
    'password_reset',
    'sale',
    (s: CredentialLinkService, a: CredentialLinkActor, id: string) => s.passwordReset(a, id),
  ],
] as const)('%s permissions', (_purpose, key, run) => {
  const call = (f: Fixture, actor: string, id: string) => run(service, f.actor(actor), id);
  it('case 1: a manager in scope succeeds', async () => {
    const f = await fixture();
    expect(await status(call(f, 'mgr', f.ids[key]!))).toBe(200);
  });
  it('case 2: without user.manage it is 403 PERMISSION_DENIED', async () => {
    const f = await fixture();
    expect(await status(call(f, 'plain', f.ids[key]!))).toBe('403 PERMISSION_DENIED');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
  });
  it('case 3: a target outside the scope is 404', async () => {
    const f = await fixture();
    expect(await status(call(f, 'mgr', f.ids.far!))).toBe('404 NOT_FOUND');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
  });
  it('case 4: a user of another tenant is 404', async () => {
    const [a, b] = [await fixture(), await fixture()];
    expect(await status(call(a, 'mgr', b.ids[key]!))).toBe('404 NOT_FOUND');
    expect(await tokenRows(b.tenantId)).toHaveLength(0);
  });
  it('a covered but stronger target is 403 ROLE_ESCALATION', async () => {
    const f = await fixture();
    expect(await status(call(f, 'mgr', f.ids.strong!))).toBe('403 ROLE_ESCALATION');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
  });
  it('an owner target is 403 ROLE_ESCALATION for a chain-wide non-owner manager', async () => {
    const f = await fixture();
    expect(await status(call(f, 'chain', f.ids.owner!))).toBe('403 ROLE_ESCALATION');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
  });
  it('a disabled actor is 403 PERMISSION_DENIED', async () => {
    const f = await fixture();
    expect(await status(call(f, 'offDuty', f.ids[key]!))).toBe('403 PERMISSION_DENIED');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
  });
  it('an unknown actor id is 403 PERMISSION_DENIED', async () => {
    const f = await fixture();
    const ghost = { tenantId: f.tenantId, userId: uuidv7() };
    expect(await status(run(service, ghost, f.ids[key]!))).toBe('403 PERMISSION_DENIED');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
  });
  it('self-targeting is 409 SELF_TARGET with nothing written, even for the owner', async () => {
    const f = await fixture();
    expect(await status(call(f, 'mgr', f.ids.mgr!))).toBe('409 SELF_TARGET');
    expect(await status(call(f, 'owner', f.ids.owner!))).toBe('409 SELF_TARGET');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
    expect(await auditCount(f.tenantId, 'user.activation_link_created')).toBe(0);
    expect(await auditCount(f.tenantId, 'user.password_reset_link_created')).toBe(0);
  });
});

describe('atomicity and secrecy', () => {
  it('an audit failure rolls the new link back and keeps the previous one live', async () => {
    const f = await fixture();
    const first = await service.activation(f.actor('mgr'), f.ids.invited!);
    const failing = new CredentialLinkService({
      record: () => Promise.reject(new Error('audit down')),
    } as unknown as AuditWriter);
    await expect(failing.activation(f.actor('mgr'), f.ids.invited!)).rejects.toThrow('audit down');
    const rows = await tokenRows(f.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.live).toBe(true);
    expect(rows[0]!.token_hash.equals(credentialTokenDigest(first.token))).toBe(true);
    expect(await auditCount(f.tenantId, 'user.activation_link_created')).toBe(1);
  });

  it('the transaction-level helper returns the token only to its caller and rolls back with it', async () => {
    const f = await fixture();
    const input = {
      tenantId: f.tenantId,
      actorUserId: f.ids.mgr!,
      userId: f.ids.invited!,
      purpose: 'activation',
    } as const;
    await expect(
      withTenant(f.tenantId, async (tx) => {
        await issueCredentialLink(tx, writer, input);
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    expect(await tokenRows(f.tenantId)).toHaveLength(0);
    expect(await auditCount(f.tenantId, 'user.activation_link_created')).toBe(0);
    const out = await withTenant(f.tenantId, (tx) => issueCredentialLink(tx, writer, input));
    expect(await tokenRows(f.tenantId)).toHaveLength(1);
    expect(out.token).toHaveLength(43);
  });

  it('no token, digest or link reaches audit rows or outbox payloads', async () => {
    const f = await fixture();
    const act = await service.activation(f.actor('mgr'), f.ids.invited!);
    const rst = await service.passwordReset(f.actor('mgr'), f.ids.sale!);
    const dump = await withTenant(f.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ t: string }>(sql`
        SELECT row_to_json(a)::text AS t FROM audit_logs a
        UNION ALL SELECT row_to_json(o)::text FROM outbox_events o`);
      return rows.map((r) => r.t).join('\n');
    });
    for (const out of [act, rst]) {
      const hex = credentialTokenDigest(out.token).toString('hex');
      const b64 = credentialTokenDigest(out.token).toString('base64');
      for (const secret of [out.token, hex, b64]) expect(dump).not.toContain(secret);
    }
    expect(dump).not.toMatch(/#[A-Za-z0-9_-]{43}/);
  });
});
