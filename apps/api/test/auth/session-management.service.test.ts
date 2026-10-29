// Transactional session revocation (S1-09b): per-user/session predicates, current-session
// exclusion, atomic audit + user.sessions_revoked event, rollback, idempotence, the login race and
// the four permission cases of the administrative path, as spa_app under RLS.
import { sessionsRevokedEventSchema } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  SESSION_REVOKE_REASONS,
  userBranchRoles,
  users,
  userSessions,
} from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  type SessionActor,
  SessionManagementService,
} from '../../src/modules/auth/session-management.service.js';
import { revokeSessionsWithEffects } from '../../src/modules/auth/session-revocation.js';
import {
  createSession,
  lockUserSession,
  rotateRefreshToken,
} from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const LIFETIMES = { idleSeconds: 3600, absoluteSeconds: 86_400 };
const audit = new AuditWriter();
const service = new SessionManagementService(audit);

const open = (tx: Tx, userId: string) =>
  createSession(tx, { userId, refreshTokenDigest: generateRefreshToken().digest }, LIFETIMES);

async function fixture() {
  const tenantId = await createTestTenant('Spa session revocation');
  const [b1, b2] = [uuidv7(), uuidv7()];
  const ids = Object.fromEntries(
    ['mgr', 'sale', 'sale2', 'far', 'plain', 'strong'].map((k) => [k, uuidv7()]),
  ) as Record<string, string>;
  const sessions: Record<string, string[]> = {};
  await withTenant(tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'CS1' },
      { id: b2, tenantId, name: 'CS2' },
    ]);
    const strongRole = uuidv7();
    await tx.insert(roles).values({ id: strongRole, tenantId, name: 'Mạnh' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: strongRole, permissionKey: 'chat.view', scope: 'all' });
    for (const [k, id] of Object.entries(ids)) {
      await tx
        .insert(users)
        .values({ id, tenantId, fullName: k, email: `${id}@spa.vn`, status: 'active' });
    }
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: ids.mgr!, branchId: b1, roleId: sys.manager },
      { tenantId, userId: ids.sale!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.sale2!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.plain!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.far!, branchId: b2, roleId: sys.sale },
      { tenantId, userId: ids.strong!, branchId: b1, roleId: strongRole },
    ]);
    for (const k of ['mgr', 'sale', 'sale2', 'far', 'plain', 'strong']) {
      sessions[k] = [
        (await open(tx, ids[k]!)).sessionId,
        (await open(tx, ids[k]!)).sessionId,
        (await open(tx, ids[k]!)).sessionId,
      ].sort();
    }
  });
  const actor = (k: string, sessionId = sessions[k]![0]!): SessionActor => ({
    tenantId,
    userId: ids[k]!,
    sessionId,
  });
  return { tenantId, ids, sessions, actor };
}

const state = (tenantId: string, userId: string) =>
  withTenant(tenantId, async (tx) => {
    const rows = await tx
      .select({
        id: userSessions.id,
        reason: userSessions.revokeReason,
        at: userSessions.revokedAt,
      })
      .from(userSessions)
      .where(eq(userSessions.userId, userId))
      .orderBy(userSessions.id);
    return rows.map((r) => `${r.id}:${r.at === null ? 'live' : r.reason}`);
  });
const live = (tenantId: string, userId: string) =>
  state(tenantId, userId).then((s) =>
    s.filter((x) => x.endsWith(':live')).map((x) => x.slice(0, 36)),
  );
const trail = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const a = await tx.execute<{ object_id: string; actor_kind: string; reason: string }>(
      sql`SELECT object_id, actor_kind, after ->> 'reason' AS reason FROM audit_logs
           WHERE action = 'auth.session_revoked' ORDER BY object_id`,
    );
    const e = await tx.execute<{ payload: unknown; payload_version: number }>(
      sql`SELECT payload, payload_version FROM outbox_events
           WHERE event_type = 'user.sessions_revoked' ORDER BY id`,
    );
    return { audits: a.rows, events: e.rows };
  });
/** Waits until some backend of this database is blocked on a lock (the sweep behind the login). */
async function blockedOnLock(tenantId: string) {
  for (let i = 0; i < 200; i++) {
    const { rows } = await withTenant(tenantId, (tx) =>
      tx.execute(sql`SELECT 1 FROM pg_stat_activity
                      WHERE datname = current_database() AND wait_event_type = 'Lock'`),
    );
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no backend blocked on a lock');
}
const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

describe('self operations', () => {
  it('revokes the other sessions and keeps the current one: audit per session, one event', async () => {
    const f = await fixture();
    const current = f.sessions.sale![1]!;
    const out = await service.revokeOtherSessions(f.actor('sale', current));
    expect(out.revokedIds).toEqual([f.sessions.sale![0]!, f.sessions.sale![2]!]);
    expect(await live(f.tenantId, f.ids.sale!)).toEqual([current]);
    expect(await live(f.tenantId, f.ids.sale2!)).toEqual(f.sessions.sale2); // untouched
    const { audits, events } = await trail(f.tenantId);
    expect(audits.map((a) => `${a.object_id}/${a.actor_kind}/${a.reason}`)).toEqual(
      out.revokedIds.map((id) => `${id}/user/self`),
    );
    expect(events).toHaveLength(1);
    const payload = sessionsRevokedEventSchema.parse(events[0]!.payload);
    expect(payload).toMatchObject({
      userId: f.ids.sale,
      reason: 'self',
      mode: 'all-except-current',
      keptSessionId: current,
      sessionIds: out.revokedIds,
      sessionCount: 2,
    });
    expect(events[0]!.payload_version).toBe(1);
  });

  it('may revoke the current session; repeating is 404 and creates no second audit or event', async () => {
    const f = await fixture();
    const current = f.sessions.sale![0]!;
    const actor = f.actor('sale', current);
    expect(await service.revokeOwnSession(actor, current)).toMatchObject({
      revokedIds: [current],
      wasCurrent: true,
    });
    await expect(service.revokeOwnSession(actor, current)).rejects.toMatchObject({ status: 404 });
    const { audits, events } = await trail(f.tenantId);
    expect(audits).toHaveLength(1);
    expect(events).toHaveLength(1);
    const again = await service.revokeOtherSessions(actor);
    expect(again.revokedIds).toHaveLength(2);
    expect((await service.revokeOtherSessions(actor)).revokedIds).toEqual([]);
    expect((await trail(f.tenantId)).events).toHaveLength(2);
  });

  it("binds user and session id: another user's, unknown or malformed id is 404", async () => {
    const f = await fixture();
    const a = f.actor('sale');
    for (const id of [f.sessions.sale2![0]!, uuidv7(), 'not-a-uuid']) {
      expect(await status(service.revokeOwnSession(a, id))).toBe('404 NOT_FOUND');
    }
    expect(await live(f.tenantId, f.ids.sale2!)).toEqual(f.sessions.sale2);
    expect((await trail(f.tenantId)).events).toEqual([]);
    const other = await fixture(); // another tenant: its session id is invisible
    const cross = { ...f.actor('sale'), tenantId: other.tenantId };
    expect(await status(service.revokeOwnSession(cross, f.sessions.sale![0]!))).toBe(
      '404 NOT_FOUND',
    );
  });
});

describe('administrative operations', () => {
  it('case 1: a manager revokes one session or all sessions of a user in scope, reason manager', async () => {
    const f = await fixture();
    const mgr = f.actor('mgr');
    const one = f.sessions.sale![0]!;
    expect((await service.revokeUserSession(mgr, f.ids.sale!, one)).revokedIds).toEqual([one]);
    const all = await service.revokeAllUserSessions(mgr, f.ids.sale!);
    expect(all.revokedIds).toEqual([f.sessions.sale![1]!, f.sessions.sale![2]!]);
    expect(await live(f.tenantId, f.ids.sale!)).toEqual([]);
    expect(await live(f.tenantId, f.ids.mgr!)).toEqual(f.sessions.mgr);
    const { audits, events } = await trail(f.tenantId);
    expect(audits).toHaveLength(3);
    expect(new Set(audits.map((a) => `${a.actor_kind}/${a.reason}`))).toEqual(
      new Set(['user/manager']),
    );
    expect(events.map((e) => sessionsRevokedEventSchema.parse(e.payload).mode)).toEqual([
      'selected',
      'all',
    ]);
    expect((await service.revokeAllUserSessions(mgr, f.ids.sale!)).revokedIds).toEqual([]);
    expect((await trail(f.tenantId)).events).toHaveLength(2);
  });

  it('binds the target user id and session id: a session of another user is 404', async () => {
    const f = await fixture();
    const mgr = f.actor('mgr');
    expect(await status(service.revokeUserSession(mgr, f.ids.sale!, f.sessions.sale2![0]!))).toBe(
      '404 NOT_FOUND',
    );
    expect(await live(f.tenantId, f.ids.sale2!)).toEqual(f.sessions.sale2);
  });

  it('case 2: without user.manage it is 403 PERMISSION_DENIED and nothing changes', async () => {
    const f = await fixture();
    expect(await status(service.revokeAllUserSessions(f.actor('plain'), f.ids.sale!))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(await live(f.tenantId, f.ids.sale!)).toEqual(f.sessions.sale);
  });

  it('case 3: a target outside the scope is 404', async () => {
    const f = await fixture();
    expect(await status(service.revokeAllUserSessions(f.actor('mgr'), f.ids.far!))).toBe(
      '404 NOT_FOUND',
    );
    expect(await live(f.tenantId, f.ids.far!)).toEqual(f.sessions.far);
  });

  it('a covered but stronger target is 403 ROLE_ESCALATION', async () => {
    const f = await fixture();
    expect(await status(service.revokeAllUserSessions(f.actor('mgr'), f.ids.strong!))).toBe(
      '403 ROLE_ESCALATION',
    );
    expect(await live(f.tenantId, f.ids.strong!)).toEqual(f.sessions.strong);
  });

  it('case 4: a user of another tenant is 404', async () => {
    const [a, b] = [await fixture(), await fixture()];
    expect(await status(service.revokeAllUserSessions(a.actor('mgr'), b.ids.sale!))).toBe(
      '404 NOT_FOUND',
    );
    expect(await live(b.tenantId, b.ids.sale!)).toEqual(b.sessions.sale);
  });

  it('rechecks authorization inside the transaction: a demoted actor is refused', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, f.ids.mgr!)),
    );
    expect(await status(service.revokeAllUserSessions(f.actor('mgr'), f.ids.sale!))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(await live(f.tenantId, f.ids.sale!)).toEqual(f.sessions.sale);
  });
});

describe('atomicity and races', () => {
  it('rolls back sessions, audits and event together when a later write fails', async () => {
    const f = await fixture();
    let calls = 0;
    const failing = {
      record: (tx: Tx, e: Parameters<AuditWriter['record']>[1]) => {
        if (++calls === 2) throw new Error('boom');
        return audit.record(tx, e);
      },
    } as AuditWriter;
    await expect(
      withTenant(f.tenantId, (tx) =>
        revokeSessionsWithEffects(tx, failing, {
          mode: 'all',
          userId: f.ids.sale!,
          reason: 'manager',
          actor: { kind: 'user', id: f.ids.mgr! },
        }),
      ),
    ).rejects.toThrow('boom');
    expect(await live(f.tenantId, f.ids.sale!)).toEqual(f.sessions.sale);
    expect(await trail(f.tenantId)).toEqual({ audits: [], events: [] });
  });

  it('a login that holds the user row before the sweep cannot leave a surviving session', async () => {
    const f = await fixture();
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    const login = withTenant(f.tenantId, async (tx) => {
      await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, f.ids.sale!))
        .for('no key update');
      const s = await open(tx, f.ids.sale!);
      entered();
      await gate;
      return s.sessionId;
    });
    await inside;
    const sweep = service.revokeAllUserSessions(f.actor('mgr'), f.ids.sale!);
    await blockedOnLock(f.tenantId);
    release();
    const [created, out] = await Promise.all([login, sweep]);
    expect(out.revokedIds).toContain(created);
    expect(await live(f.tenantId, f.ids.sale!)).toEqual([]);
  });

  it('a refresh after the revocation finds the session revoked and rotates nothing', async () => {
    const f = await fixture();
    const digest = generateRefreshToken().digest;
    const made = await withTenant(f.tenantId, (tx) =>
      createSession(tx, { userId: f.ids.sale!, refreshTokenDigest: digest }, LIFETIMES),
    );
    await service.revokeAllUserSessions(f.actor('mgr'), f.ids.sale!);
    const out = await withTenant(f.tenantId, (tx) =>
      rotateRefreshToken(tx, digest, generateRefreshToken().digest, { idleSeconds: 3600 }),
    );
    expect(out).toMatchObject({ kind: 'revoked', sessionId: made.sessionId });
  });
});

describe('review round 1', () => {
  it("does not lock another user's session: the owner's refresh is not blocked", async () => {
    const f = await fixture();
    const digest = generateRefreshToken().digest;
    const victim = await withTenant(f.tenantId, (tx) =>
      createSession(tx, { userId: f.ids.sale2!, refreshTokenDigest: digest }, LIFETIMES),
    );
    let locked!: () => void;
    let release!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const gate = new Promise<void>((r) => (release = r));
    const holder = withTenant(f.tenantId, async (tx) => {
      expect(await lockUserSession(tx, f.ids.sale!, victim.sessionId)).toBeUndefined();
      locked();
      await gate;
    });
    await held;
    const rotated = await Promise.race([
      withTenant(f.tenantId, (tx) =>
        rotateRefreshToken(tx, digest, generateRefreshToken().digest, { idleSeconds: 3600 }),
      ),
      new Promise((r) => setTimeout(() => r('blocked'), 3000)),
    ]);
    release();
    await holder;
    expect(rotated).toMatchObject({ kind: 'rotated' });
  });

  it('an expired session is neither revoked nor audited, in bulk or selected', async () => {
    const f = await fixture();
    const expired = (
      await withTenant(f.tenantId, (tx) =>
        createSession(
          tx,
          { userId: f.ids.sale!, refreshTokenDigest: generateRefreshToken().digest },
          { idleSeconds: 1, absoluteSeconds: 1 },
        ),
      )
    ).sessionId;
    await new Promise((r) => setTimeout(r, 1200)); // the database clock passes the expiry
    const mgr = f.actor('mgr');
    const rest = (await live(f.tenantId, f.ids.sale!)).filter((id) => id !== expired);
    const out = await service.revokeAllUserSessions(mgr, f.ids.sale!);
    expect(out.revokedIds).toEqual(rest);
    await expect(service.revokeUserSession(mgr, f.ids.sale!, expired)).rejects.toMatchObject({
      status: 404,
    });
    expect((await trail(f.tenantId)).audits).toHaveLength(rest.length);
  });

  it('the event reason enum equals the database revoke reasons', () => {
    expect([...sessionsRevokedEventSchema.shape.reason.options].sort()).toEqual(
      [...SESSION_REVOKE_REASONS].sort(),
    );
  });
});
