// Tenant side of a suspension (S1-16m; CLAUDE.md invariant 1, Q-19 (a)) against the real database
// and Redis: the session cutoff voids sessions for good (also after reactivation), the durable
// revocation consumer, the pub/sub subscriber's refusals, and the lock that makes a suspension in
// flight wait for a concurrent login. Platform calls go through the approved definers only.
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PLATFORM_TENANT_EVENTS, TENANT_SUSPENDED } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenants, userSessions, users } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { revokeSessionsWithEffects } from '../../src/modules/auth/session-revocation.js';
import {
  sweepCutOffSessions,
  tenantSuspendedSubscription,
} from '../../src/modules/auth/tenant-suspension.consumer.js';
import {
  TOKEN_CLEANUP_JOB,
  tokenCleanupHandlers,
} from '../../src/modules/auth/token-cleanup.job.js';
import {
  createSession,
  isSessionActive,
  rotateRefreshToken,
} from '../../src/modules/auth/sessions.repository.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { EventSubscriber } from '../../src/platform/outbox/subscriber.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { insertSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { createProvisionedTenant } from '../support/provisioned-tenant-fixture.js';

const LIFE = { idleSeconds: 3600, absoluteSeconds: 7200 };
const digest = () => createHash('sha256').update(randomBytes(32)).digest();

let tenantId = '';
let adminId = '';
let ownerId = '';

const suspend = () =>
  withPlatformTenant(tenantId, (tx) =>
    tx.execute(
      sql`SELECT public.platform_suspend_tenant(${tenantId}::uuid, ${adminId}::uuid, NULL, NULL)`,
    ),
  );
const reactivate = () =>
  withPlatformTenant(tenantId, (tx) =>
    tx.execute(
      sql`SELECT public.platform_reactivate_tenant(${tenantId}::uuid, ${adminId}::uuid, NULL, NULL)`,
    ),
  );
const newSession = () =>
  withTenant(tenantId, async (tx) => {
    const refresh = digest();
    const s = await createSession(tx, { userId: ownerId, refreshTokenDigest: refresh }, LIFE);
    return { ...s, refresh };
  });
const active = (s: { sessionId: string }) =>
  withTenant(tenantId, (tx) => isSessionActive(tx, { sub: ownerId, sid: s.sessionId }));

beforeAll(async () => {
  const t = await createProvisionedTenant();
  tenantId = t.tenantId;
  adminId = t.adminId;
  ownerId = await withTenant(tenantId, async (tx) => {
    const [u] = await tx.select({ id: users.id }).from(users);
    await tx.update(users).set({ status: 'active' }).where(eq(users.id, u!.id));
    return u!.id;
  });
});
afterAll(closeDatabase);

describe('session cutoff', () => {
  it('voids sessions at suspension for good: not after reactivation, not refreshable; new ones live', async () => {
    const old = await newSession();
    expect(await active(old)).toBe(true);
    await sleep(5);
    await suspend();
    expect(await active(old)).toBe(false);
    expect(
      (
        await withTenant(tenantId, (tx) =>
          rotateRefreshToken(tx, old.refresh, digest(), { idleSeconds: 3600 }),
        )
      ).kind,
    ).toBe('expired');
    await reactivate();
    expect(await active(old)).toBe(false); // the cutoff is kept: old sessions never revive
    const fresh = await newSession();
    expect(await active(fresh)).toBe(true);
    // A session made AFTER the reactivation refreshes: only sessions at or before the cutoff are void.
    const rotated = await withTenant(tenantId, (tx) =>
      rotateRefreshToken(tx, fresh.refresh, digest(), { idleSeconds: 3600 }),
    );
    expect(rotated.kind).toBe('rotated');
    const cutoff = await withTenant(
      tenantId,
      async (tx) => (await tx.select({ c: tenants.sessionCutoffAt }).from(tenants))[0]!.c,
    );
    expect(cutoff).not.toBeNull();
  });

  it('a suspension in flight makes a concurrent shared-lock read wait, then see "suspended"', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let suspended!: () => void;
    const started = new Promise<void>((r) => (suspended = r));
    const suspension = withPlatformTenant(tenantId, async (tx) => {
      await tx.execute(
        sql`SELECT public.platform_suspend_tenant(${tenantId}::uuid, ${adminId}::uuid, NULL, NULL)`,
      );
      suspended();
      await held;
    });
    await started;
    let seen: string | undefined;
    const login = withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .select({ s: tenants.status })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .for('share');
      seen = row?.s;
    });
    await sleep(300);
    expect(seen).toBeUndefined(); // still waiting for the suspension's commit
    release();
    await suspension;
    await login;
    expect(seen).toBe('suspended');
    await reactivate();
  });
});

const sessionAudits = (sessionId: string) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{ actor_kind: string; after: { reason: string } }>(
          sql`SELECT actor_kind, after FROM audit_logs WHERE action = 'auth.session_revoked' AND object_id = ${sessionId}`,
        )
      ).rows,
  );
const revokedOf = (sessionId: string) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx
          .select({ r: userSessions.revokeReason, at: userSessions.revokedAt })
          .from(userSessions)
          .where(eq(userSessions.id, sessionId))
      )[0],
  );

describe('durable revocation', () => {
  it('sweeps the sessions the cutoff voided: reason, one system audit each, idempotent', async () => {
    const a = await newSession();
    const b = await newSession();
    await sleep(5);
    await suspend();
    expect(await sweepCutOffSessions(tenantId, 1)).toBeGreaterThanOrEqual(2); // batches of one
    for (const s of [a, b]) {
      expect((await revokedOf(s.sessionId))?.r).toBe('tenant_suspended');
      const audits = await sessionAudits(s.sessionId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actor_kind: 'system',
        after: { reason: 'tenant_suspended' },
      });
    }
    expect(await sweepCutOffSessions(tenantId)).toBe(0);
    expect(await sessionAudits(a.sessionId)).toHaveLength(1);
    await reactivate();
  });

  it('still revokes when the pub/sub message is lost: the token-cleanup job reconciles', async () => {
    const lost = await newSession();
    await sleep(5);
    await suspend();
    await reactivate();
    expect((await revokedOf(lost.sessionId))?.at).toBeNull(); // nobody heard the event
    const handler = tokenCleanupHandlers()[TOKEN_CLEANUP_JOB]![1]!;
    if (!('handle' in handler)) throw new Error('expected token cleanup transaction handler');
    await withTenant(tenantId, (tx) =>
      handler.handle(tx, {}, { jobId: uuidv7(), tenantId } as never),
    );
    expect((await revokedOf(lost.sessionId))?.r).toBe('tenant_suspended');
    expect(await sessionAudits(lost.sessionId)).toHaveLength(1);
  });

  it('does not touch another tenant (RLS), nor a session created after the cutoff', async () => {
    const other = await createProvisionedTenant();
    expect(await sweepCutOffSessions(other.tenantId)).toBe(0);
    const after = await newSession();
    expect(await sweepCutOffSessions(tenantId)).toBe(0);
    expect((await revokedOf(after.sessionId))?.at).toBeNull();
    expect(await active(after)).toBe(true);
  });

  it("revoking a user's sessions still works while the tenant is suspended, with audit", async () => {
    const s = await newSession();
    await sleep(5);
    await suspend();
    const result = await withTenant(tenantId, (tx) =>
      revokeSessionsWithEffects(tx, new AuditWriter(), {
        userId: ownerId,
        reason: 'user_disabled',
        actor: { kind: 'user', id: ownerId },
        mode: 'all',
      }),
    );
    expect(result.revokedIds).toContain(s.sessionId);
    expect((await revokedOf(s.sessionId))?.r).toBe('user_disabled');
    expect((await sessionAudits(s.sessionId))[0]).toMatchObject({
      after: { reason: 'user_disabled' },
    });
    await reactivate();
  });
});

// S11-03d: the same sweep also revokes customer-portal sessions the cutoff voided (hygiene only: the
// guard predicate already refuses them).
const customerSession = (forTenant = tenantId) =>
  withTenant(forTenant, async (tx) => {
    const customerId = uuidv7();
    const accountId = uuidv7();
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}::uuid, ${forTenant}::uuid, 'manual', 'Cutoff Customer')`);
    await tx.execute(sql`INSERT INTO customer_accounts (id, tenant_id, phone_enc, phone_bidx,
        key_version, phone_verified_at, customer_id, terms_accepted_at, terms_version)
      VALUES (${accountId}::uuid, ${forTenant}::uuid, ${randomBytes(33)}, ${randomBytes(32)}, 1,
        now(), ${customerId}::uuid, now(), 'v1')`);
    const sessionId = await insertSession(tx, { accountId, tokenDigest: randomBytes(32) });
    return { sessionId, accountId };
  });
const customerRevoked = (forTenant: string, sessionId: string) =>
  withTenant(forTenant, async (tx) => {
    const { rows } = await tx.execute<{ r: string | null; at: Date | null }>(
      sql`SELECT revoke_reason AS r, revoked_at AS at FROM customer_sessions WHERE id = ${sessionId}::uuid`,
    );
    return rows[0]!;
  });

describe('customer portal sessions', () => {
  it('sweeps customer sessions created before the cutoff with the staff ones, leaves later ones, is idempotent', async () => {
    const other = await createProvisionedTenant();
    const foreign = await customerSession(other.tenantId);
    const staff = await newSession();
    const old = await customerSession();
    await sleep(5);
    await suspend();
    expect(await sweepCutOffSessions(tenantId, 1)).toBeGreaterThanOrEqual(2);
    expect((await revokedOf(staff.sessionId))?.r).toBe('tenant_suspended');
    expect(await customerRevoked(tenantId, old.sessionId)).toMatchObject({ r: 'tenant_cutoff' });
    expect((await customerRevoked(tenantId, old.sessionId)).at).not.toBeNull();
    const audits = await withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ after: Record<string, unknown>; actor_kind: string }>(
        sql`SELECT after, actor_kind FROM audit_logs
          WHERE action = 'portal.sessions_revoked' AND object_id = ${old.accountId}::uuid`,
      );
      return rows;
    });
    expect(audits).toEqual([
      { after: { reason: 'tenant_cutoff', count: 1 }, actor_kind: 'system' },
    ]);
    expect(await sweepCutOffSessions(tenantId)).toBe(0); // idempotent
    await reactivate();
    const later = await customerSession();
    expect(await sweepCutOffSessions(tenantId)).toBe(0);
    expect((await customerRevoked(tenantId, later.sessionId)).at).toBeNull();
    expect((await customerRevoked(tenantId, old.sessionId)).r).toBe('tenant_cutoff'); // stays void
    expect((await customerRevoked(other.tenantId, foreign.sessionId)).at).toBeNull();
  });
});

describe('pub/sub subscriber', () => {
  it('delivers a valid tenant.suspended event and refuses channel/tenant mismatches and bad data', async () => {
    const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
    const conn = new Redis(redisOptions(config.redis));
    const pub = new Redis(redisOptions(config.redis));
    const got: string[] = [];
    const reports: string[] = [];
    const sub = new EventSubscriber(
      conn,
      [
        {
          ...tenantSuspendedSubscription,
          handle: async (e) =>
            void got.push(
              `${e.tenantId}:${(e.data as { sessionCutoffAt: string }).sessionCutoffAt}`,
            ),
        },
      ],
      (code) => reports.push(code),
    );
    await sub.start();
    const at = '2026-11-01T10:00:00.123456Z';
    const data = { tenantId, status: 'suspended', sessionCutoffAt: at, changedAt: at };
    const msg = (over: Record<string, unknown> = {}) =>
      JSON.stringify({
        eventId: uuidv7(),
        tenantId,
        type: TENANT_SUSPENDED,
        version: 1,
        data,
        ...over,
      });
    const channel = eventChannel(tenantId, TENANT_SUSPENDED);
    await pub.publish(channel, msg());
    await pub.publish(channel, msg({ tenantId: uuidv7() })); // message names another tenant
    await pub.publish(channel, msg({ version: 2 }));
    await pub.publish(channel, msg({ data: { ...data, status: 'active' } }));
    await pub.publish(channel, 'not json');
    await pub.publish(eventChannel(uuidv7(), TENANT_SUSPENDED), msg()); // channel tenant differs
    for (let i = 0; i < 50 && reports.length < 5; i += 1) await sleep(40);
    await sub.close();
    pub.disconnect();
    expect(got).toEqual([`${tenantId}:${at}`]);
    expect(reports).toEqual([
      'EVENT_INVALID',
      'EVENT_INVALID',
      'EVENT_INVALID',
      'EVENT_INVALID',
      'EVENT_INVALID',
    ]);
    expect(PLATFORM_TENANT_EVENTS[TENANT_SUSPENDED][1].safeParse(data).success).toBe(true);
  });
});
