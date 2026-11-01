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
import {
  revokeSuspendedTenantSessions,
  tenantSuspendedSubscription,
} from '../../src/modules/auth/tenant-suspension.consumer.js';
import {
  createSession,
  isSessionActive,
  rotateRefreshToken,
} from '../../src/modules/auth/sessions.repository.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { EventSubscriber } from '../../src/platform/outbox/subscriber.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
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

describe('durable revocation', () => {
  it('revokes the tenant sessions up to the cutoff with reason tenant_suspended, idempotently', async () => {
    const s = await newSession();
    const n = await revokeSuspendedTenantSessions(
      tenantId,
      new Date(Date.now() + 60_000).toISOString(),
    );
    expect(n).toBeGreaterThanOrEqual(1);
    const row = await withTenant(
      tenantId,
      async (tx) =>
        (
          await tx
            .select({ r: userSessions.revokeReason })
            .from(userSessions)
            .where(eq(userSessions.id, s.sessionId))
        )[0],
    );
    expect(row?.r).toBe('tenant_suspended');
    expect(
      await revokeSuspendedTenantSessions(tenantId, new Date(Date.now() + 60_000).toISOString()),
    ).toBe(0);
  });

  it('does not touch another tenant (RLS) and a session after the cutoff is left alone', async () => {
    const other = await createProvisionedTenant();
    const before = await withTenant(tenantId, (tx) =>
      tx.select({ id: userSessions.id }).from(userSessions),
    );
    expect(before.length).toBeGreaterThan(0);
    expect(
      await revokeSuspendedTenantSessions(
        other.tenantId,
        new Date(Date.now() + 60_000).toISOString(),
      ),
    ).toBe(0);
    const s = await newSession();
    await revokeSuspendedTenantSessions(tenantId, new Date(Date.now() - 3600_000).toISOString());
    const row = await withTenant(
      tenantId,
      async (tx) =>
        (
          await tx
            .select({ r: userSessions.revokedAt })
            .from(userSessions)
            .where(eq(userSessions.id, s.sessionId))
        )[0],
    );
    expect(row?.r).toBeNull();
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
