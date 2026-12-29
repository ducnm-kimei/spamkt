// S35-03: the candidate predicate of support/visibility-probe.ts shows exactly what today's
// conversation visibility shows (literal expected sets, both sides), and the probe itself counts the
// right statement and reports numbers only. Diagnostic: nothing here changes production code.
// Real PostgreSQL, spa_app under RLS.
import { type EffectivePermissions, PLATFORM_BLOCKED_GLOBAL_IDS, type Scope } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, conversations, userBranchRoles, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  type ConversationAccess,
  conversationAccessOf,
  findConversationInScope,
} from '../../src/modules/chat/conversation-scope.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { conversationVisible, lostConversation } from '../../src/modules/realtime/recipients.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { onGatewayConnection } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import {
  candidateScopeWhere,
  explainVisibility,
  print,
  timeVisibility,
} from '../support/visibility-probe.js';

afterAll(closeDatabase);

// customer_global_ids is unique per (tenant, globalId): one blocked id per customer that needs one.
const blocked = (i: number) => PLATFORM_BLOCKED_GLOBAL_IDS[i]!;

interface World {
  tenantId: string;
  accountId: string;
  b1: string;
  b2: string;
  me: string;
  other: string;
  nobody: string;
}
interface Thread {
  customerId: string | null;
  conversationId: string;
  uid: string;
}

async function world(name: string): Promise<World> {
  const tenantId = await createTestTenant(`${name} ${uuidv7()}`);
  const [b1, b2, me, other, nobody] = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  const accountId = await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'B1' },
      { id: b2, tenantId, name: 'B2' },
    ]);
    await tx.insert(users).values(
      [me, other, nobody].map((id) => ({
        id,
        tenantId,
        fullName: 'User',
        email: `${id}@spa.vn`,
        status: 'active' as const,
      })),
    );
    // Created in B1: a trigger links the account to B1 only.
    const account = await createChannelAccount(
      tx,
      { tenantId, branchId: b1, kind: 'zalo_personal', createdBy: me },
      100,
    );
    if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    return account.id;
  });
  return { tenantId, accountId, b1, b2, me, other, nobody };
}

async function customer(w: World, provisional = true): Promise<string> {
  const id = uuidv7();
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source, provisional)
      VALUES (${id}, ${w.tenantId}, 'zalo', ${provisional})`),
  );
  return id;
}

/** A 1-1 conversation of a new customer carrying `globalIds`. */
async function thread(w: World, globalIds: string[], provisional = true): Promise<Thread> {
  const customerId = await customer(w, provisional);
  const conversationId = uuidv7();
  const uid = `uid-${uuidv7()}`;
  await withTenant(w.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
        channel_account_id, value)
      VALUES (${uuidv7()}, ${w.tenantId}, ${customerId}, 'zalo_uid', ${w.accountId}, ${uid})`);
    for (const globalId of globalIds)
      await tx.execute(sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id,
          source_channel_account_id)
        VALUES (${w.tenantId}, ${globalId}, ${customerId}, ${w.accountId})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${conversationId}, ${w.tenantId}, ${w.b1}, ${w.accountId}, ${customerId}, 'user',
        ${uid}, 'open', now(), now())`);
  });
  return { customerId, conversationId, uid };
}

async function group(w: World): Promise<Thread> {
  const conversationId = uuidv7();
  const uid = `grp-${uuidv7()}`;
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${conversationId}, ${w.tenantId}, ${w.b1}, ${w.accountId}, NULL, 'group', ${uid},
        'open', now(), now())`),
  );
  return { customerId: null, conversationId, uid };
}

/** A friend-list row of the gateway carrying a blocked globalId for `uid`. */
async function blockedContact(w: World, uid: string): Promise<void> {
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    await query("SELECT set_config('app.tenant_id', $1, true)", [w.tenantId]);
    await query(
      `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
         global_id, is_friend, last_synced_at)
       VALUES ($1, $2, $3, 'user', $4, $5, true, now())`,
      [uuidv7(), w.tenantId, w.accountId, uid, blocked(0)],
    );
    await query('COMMIT');
  });
}

/** `keptId` absorbed a new, otherwise empty customer. */
async function merge(w: World, keptId: string, actorUserId: string | null): Promise<void> {
  const mergedId = await customer(w);
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customer_merges (id, tenant_id, kept_customer_id,
        merged_customer_id, actor_user_id, actor_kind, moved)
      VALUES (${uuidv7()}, ${w.tenantId}, ${keptId}, ${mergedId}, ${actorUserId},
        ${actorUserId === null ? 'system' : 'user'}, '{}')`),
  );
}

async function assign(w: World, customerId: string, userId: string, kind: string) {
  await asOwnerTenant(w.tenantId, (client) =>
    client.query(
      'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
      [w.tenantId, customerId, userId, kind],
    ),
  );
}

const KEYS = [
  'friendBlocked',
  'pureBlocked',
  'plusOtherId',
  'plusPhone',
  'userMerged',
  'systemMerged',
  'realPerson',
  'group',
  'plain',
] as const;
type Key = (typeof KEYS)[number];

let a: World;
let t: Record<Key, Thread>;
let foreignConversationId = '';

beforeAll(async () => {
  a = await world('Visibility A');
  await withTenant(a.tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, a.tenantId);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: a.tenantId, userId: a.me, branchId: a.b1, roleId: sys.technician });
  });

  t = {
    friendBlocked: await thread(a, []),
    pureBlocked: await thread(a, [blocked(0)]),
    plusOtherId: await thread(a, [blocked(1), 'GPERSON']),
    plusPhone: await thread(a, [blocked(2)]),
    userMerged: await thread(a, [blocked(3)]),
    systemMerged: await thread(a, [blocked(4)]),
    realPerson: await thread(a, [blocked(5)], false),
    group: await group(a),
    plain: await thread(a, []),
  };
  await blockedContact(a, t.friendBlocked.uid);
  await withTenant(a.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value,
        value_bidx)
      VALUES (${uuidv7()}, ${a.tenantId}, ${t.plusPhone.customerId}, 'phone', '+84912345678',
        decode(repeat('ab', 32), 'hex'))`),
  );
  await merge(a, t.userMerged.customerId!, a.me);
  await merge(a, t.systemMerged.customerId!, null);
  for (const key of ['pureBlocked', 'plusOtherId', 'plain'] as const)
    await assign(a, t[key].customerId!, a.me, 'technician');
  await assign(a, t.plusPhone.customerId!, a.other, 'sale');

  // Another tenant, with a blocked contact row on the uid of A's plain thread (must not reach A).
  const b = await world('Visibility B');
  await thread(b, [blocked(0)]);
  foreignConversationId = (await thread(b, [])).conversationId;
  await blockedContact(b, t.plain.uid);
});

const scope = (parts: { all?: boolean; branches?: string[]; assigned?: boolean }): Scope => ({
  all: parts.all ?? false,
  branchIds: [...(parts.branches ?? [])].sort(),
  assigned: parts.assigned ?? false,
  own: false,
});
const access = (view?: Scope, queue?: Scope, branchFilter?: string[]): ConversationAccess => ({
  userId: a.me,
  view,
  queue,
  branchFilter,
});

async function currentlyVisible(id: string, by: ConversationAccess): Promise<boolean> {
  try {
    await withTenant(a.tenantId, (tx) => findConversationInScope(tx, by, id));
    return true;
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(404);
    expect((error as AppException).code).toBe('NOT_FOUND');
    return false;
  }
}

async function candidateVisible(id: string, by: ConversationAccess): Promise<boolean> {
  const rows = await withTenant(a.tenantId, (tx) =>
    tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.id, id), candidateScopeWhere(by)))
      .limit(1),
  );
  return rows.length === 1;
}

const V: Key[] = ['plusOtherId', 'plusPhone', 'userMerged', 'realPerson', 'group', 'plain'];
const Q: Key[] = V.filter((key) => key !== 'group' && key !== 'plusPhone');

describe('candidate visibility predicate equals the current one', () => {
  const cases: [string, () => ConversationAccess, Key[]][] = [
    ['view all', () => access(scope({ all: true })), V],
    ['view branch B1', () => access(scope({ branches: [a.b1] })), V],
    ['view branch B2 (account not linked)', () => access(scope({ branches: [a.b2] })), []],
    ['view assigned', () => access(scope({ assigned: true })), ['plusOtherId', 'plain']],
    ['queue branch B1 only', () => access(undefined, scope({ branches: [a.b1] })), Q],
    [
      'view assigned + queue branch B1',
      () => access(scope({ assigned: true }), scope({ branches: [a.b1] })),
      Q,
    ],
    ['view all, filtered to B1', () => access(scope({ all: true }), undefined, [a.b1]), V],
    ['view all, filtered to B2', () => access(scope({ all: true }), undefined, [a.b2]), []],
  ];

  it.each(cases)('%s', async (_, by, expected) => {
    const current: Key[] = [];
    const candidate: Key[] = [];
    for (const key of KEYS) {
      if (await currentlyVisible(t[key].conversationId, by())) current.push(key);
      if (await candidateVisible(t[key].conversationId, by())) candidate.push(key);
    }
    expect(current.sort()).toEqual([...expected].sort());
    expect(candidate.sort()).toEqual([...expected].sort());
  });

  it('finds no unknown id and no conversation of another tenant', async () => {
    const owner = access(scope({ all: true }), scope({ all: true }));
    for (const id of [uuidv7(), foreignConversationId]) {
      expect(await currentlyVisible(id, owner)).toBe(false);
      expect(await candidateVisible(id, owner)).toBe(false);
    }
  });

  const effectiveOf = async (userId: string): Promise<EffectivePermissions> =>
    withTenant(a.tenantId, async (tx) => (await loadEffectivePermissions(tx, userId))!.effective);

  it('refuses a user without a role', async () => {
    const effective = await effectiveOf(a.nobody);
    let refusal: unknown;
    try {
      conversationAccessOf(effective, a.nobody);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(AppException);
    expect((refusal as AppException).getStatus()).toBe(403);
    await withTenant(a.tenantId, async (tx) => {
      expect(await conversationVisible(t.plain.conversationId)(tx, a.nobody, effective)).toBe(
        false,
      );
    });
  });

  it('loses the conversation as soon as the assignment is removed', async () => {
    const effective = await effectiveOf(a.me);
    const id = t.plain.conversationId;
    const visible = () =>
      withTenant(a.tenantId, (tx) => conversationVisible(id)(tx, a.me, effective));
    expect(await visible()).toBe(true);
    await asOwnerTenant(a.tenantId, (client) =>
      client.query(
        'DELETE FROM customer_assignees WHERE tenant_id = $1 AND customer_id = $2 AND user_id = $3',
        [a.tenantId, t.plain.customerId, a.me],
      ),
    );
    try {
      expect(await visible()).toBe(false);
      const lost = lostConversation(id, [a.b1], {
        removedUserIds: [a.me],
        queueBefore: false,
        queueAfter: false,
      });
      expect(await withTenant(a.tenantId, (tx) => lost(tx, a.me, effective))).toBe(true);
      expect(await candidateVisible(id, access(scope({ assigned: true })))).toBe(false);
    } finally {
      await assign(a, t.plain.customerId!, a.me, 'technician');
    }
  });
});

describe('visibility probe', () => {
  it('counts each visibility read once and explains it with numbers only', async () => {
    const owner = access(scope({ all: true }));
    const id = t.plain.conversationId;
    const calls = 3;
    const probe = timeVisibility();
    try {
      await withTenant(a.tenantId, async (tx) => {
        for (let i = 0; i < calls; i++) await findConversationInScope(tx, owner, id);
      });
      const timed = probe.snapshot();
      expect(timed.n).toBe(calls);
      expect(timed.sumMs).toBeGreaterThan(0);

      const plans = await explainVisibility(a.tenantId, owner, id);
      expect(Object.keys(plans).sort()).toEqual(['blockOnly', 'candidate', 'current']);
      for (const plan of Object.values(plans)) {
        for (const value of [plan.planningMs, plan.executionMs, plan.sharedHit, plan.sharedRead])
          expect(Number.isFinite(value)).toBe(true);
        expect(Object.keys(plan.nodes).length).toBeGreaterThan(0);
      }
      const json = JSON.stringify(plans);
      expect(json).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i);
      for (const globalId of PLATFORM_BLOCKED_GLOBAL_IDS) expect(json).not.toContain(globalId);
      expect(json).not.toContain('uid-');
      print({ kind: 'probe', ...timed, ...plans });
    } finally {
      probe.restore();
    }
  });
});
