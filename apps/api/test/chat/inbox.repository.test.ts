// S2-13a: inbox conversation repository as spa_app with RLS underneath (four permission cases,
// tab filters, microsecond cursor, unread count, phone flag, unassigned counter, no thread leak).
import { type Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, conversations, customers, users } from '../../src/db/schema/index.js';
import {
  createChannelAccount,
  markChannelAccountRemoved,
} from '../../src/modules/channel/channel-account.repository.js';
import { type ConversationAccess } from '../../src/modules/chat/conversation-scope.js';
import {
  countUnassigned,
  findConversationDetail,
  type InboxListOptions,
  listConversations,
} from '../../src/modules/chat/inbox.repository.js';
import { decodeInboxCursor } from '../../src/modules/chat/inbox-cursor.js';
import { scopedNotFound, verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

// Fixed instants inside the current UTC month (messages partitions cover it).
const now = new Date();
const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 1);
const iso = (ms: number) => new Date(base + ms).toISOString();

const USERS = ['owner', 'manager', 'sale', 'otherSale', 'tech'] as const;
type World = {
  tenantId: string;
  user: Record<(typeof USERS)[number], string>;
  q1: string;
  q2: string;
  ca1: string;
  ca2: string;
};

async function seedWorld(name: string): Promise<World> {
  const tenantId = await createTestTenant(name);
  const w: World = {
    tenantId,
    user: Object.fromEntries(USERS.map((u) => [u, uuidv7()])) as World['user'],
    q1: uuidv7(),
    q2: uuidv7(),
    ca1: uuidv7(),
    ca2: uuidv7(),
  };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values(
      USERS.map((u) => ({
        id: w.user[u],
        tenantId,
        fullName: u,
        email: `${uuidv7()}@spa.vn`,
        status: 'active' as const,
      })),
    );
    for (const [branchId, accountId] of [
      [w.q1, w.ca1],
      [w.q2, w.ca2],
    ]) {
      await tx.insert(branches).values({ id: branchId!, tenantId, name: `Branch ${branchId}` });
      const input = {
        id: accountId!,
        tenantId,
        branchId: branchId!,
        kind: 'zalo_personal' as const,
      };
      const made = await createChannelAccount(tx, { ...input, createdBy: w.user.owner }, 1);
      expect(made).toEqual({ ok: true, id: accountId });
    }
  });
  return w;
}

type ConvSpec = {
  branch: 'q1' | 'q2';
  group?: boolean;
  at: string;
  status?: 'new' | 'open' | 'waiting' | 'done';
  name?: string;
};
const threadIds: string[] = [];

/** Inserts customers (user threads) and conversations; returns the conversation and customer ids. */
async function addConversations(w: World, specs: ConvSpec[]) {
  const out: { id: string; customerId: string | null }[] = [];
  await withTenant(w.tenantId, async (tx) => {
    for (const s of specs) {
      const branchId = w[s.branch];
      const channelAccountId = s.branch === 'q1' ? w.ca1 : w.ca2;
      const customerId = s.group ? null : uuidv7();
      if (customerId !== null) {
        await tx.insert(customers).values({
          id: customerId,
          tenantId: w.tenantId,
          source: 'zalo',
          displayName: s.name ?? null,
        });
      }
      const threadId = `thr-${uuidv7()}`;
      threadIds.push(threadId);
      const id = uuidv7();
      await tx.insert(conversations).values({
        id,
        tenantId: w.tenantId,
        branchId,
        channelAccountId,
        customerId,
        threadType: s.group ? 'group' : 'user',
        threadId,
        title: s.group ? (s.name ?? 'Nhóm') : null,
        status: s.status ?? 'new',
        statusAt: new Date(s.at),
        lastMessageAt: new Date(s.at),
      });
      out.push({ id, customerId });
    }
  });
  return out;
}

async function assign(w: World, pairs: [string, string, 'sale' | 'technician' | 'doctor'][]) {
  await asOwnerTenant(w.tenantId, async (client) => {
    for (const [customerId, userId, kind] of pairs) {
      await client.query(
        'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
        [w.tenantId, customerId, userId, kind],
      );
    }
  });
}

async function addMessages(
  tx: Tx,
  w: World,
  conversationId: string,
  direction: 'inbound' | 'outbound',
  count: number,
  fromMs: number,
) {
  const origin = direction === 'inbound' ? 'customer' : 'other_device';
  await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
      channel_account_id, direction, origin, msg_type, content_kind, zalo_msg_id, received_at)
    SELECT gen_random_uuid(), ${w.tenantId}, ${iso(fromMs)}::timestamptz + n * interval '1 second',
      ${conversationId}, ${w.ca1}, ${direction}, ${origin}, 'webchat', 'text',
      'z-' || gen_random_uuid()::text, now()
    FROM generate_series(1, ${count}::int) AS n`);
}

const scope = (p: { all?: boolean; branches?: string[]; assigned?: boolean }): Scope =>
  verifiedScope({
    all: p.all ?? false,
    branchIds: [...(p.branches ?? [])].sort(),
    assigned: p.assigned ?? false,
    own: false,
  });
const access = (
  userId: string,
  view?: Scope,
  queue?: Scope,
  branchFilter?: string[],
): ConversationAccess => ({ userId, view, queue, branchFilter });

async function list(
  w: World,
  a: ConversationAccess,
  options: Partial<InboxListOptions> = {},
  phone?: Scope,
) {
  return withTenant(w.tenantId, (tx) =>
    listConversations(tx, a, phone, { filters: {}, limit: 50, slaMinutes: 15, ...options }),
  );
}
const idsOf = async (...args: Parameters<typeof list>) =>
  (await list(...args)).rows.map((r) => r.id).sort();

async function detailOrMiss(tenantId: string, a: ConversationAccess, id: string) {
  try {
    return await withTenant(tenantId, (tx) =>
      findConversationDetail(tx, a, undefined, id, undefined),
    );
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(404);
    expect((error as AppException).getResponse()).toEqual(scopedNotFound().getResponse());
    return 'NOT_FOUND' as const;
  }
}

// Tenant A: c1 (q1, Sale = sale), c2 (q1, Sale = otherSale), c3 (q1, unassigned, open),
// c4 (q1, technician only), c5 (q2, Sale = sale), c6 (q2, unassigned), g1 (q1 group), g2 (q2).
const KEYS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'g1', 'g2'] as const;
type Key = (typeof KEYS)[number];
let A!: World;
let B!: World;
const c = {} as Record<Key, { id: string; customerId: string | null }>;
let bConversation!: string;
const pick = (...keys: Key[]) => keys.map((k) => c[k].id).sort();

beforeAll(async () => {
  A = await seedWorld('Inbox repository A');
  B = await seedWorld('Inbox repository B');
  const made = await addConversations(A, [
    { branch: 'q1', at: iso(1000), name: 'Lan' },
    { branch: 'q1', at: iso(2000) },
    { branch: 'q1', at: iso(3000), status: 'open' },
    { branch: 'q1', at: iso(4000) },
    { branch: 'q2', at: iso(5000) },
    { branch: 'q2', at: iso(6000) },
    { branch: 'q1', at: iso(7000), group: true, name: 'Nhóm Q1' },
    { branch: 'q2', at: iso(8000), group: true },
  ]);
  for (const [i, key] of KEYS.entries()) c[key] = made[i]!;
  bConversation = (await addConversations(B, [{ branch: 'q1', at: iso(1000) }]))[0]!.id;
  await assign(A, [
    [c.c1.customerId!, A.user.sale, 'sale'],
    [c.c2.customerId!, A.user.otherSale, 'sale'],
    [c.c4.customerId!, A.user.tech, 'technician'],
    [c.c5.customerId!, A.user.sale, 'sale'],
  ]);
  // Two phone identities for c1's customer: the earliest is returned.
  await withTenant(A.tenantId, async (tx) => {
    for (const [value, ms] of [
      ['+84922222222', 2 * 3_600_000],
      ['+84911111111', 3_600_000],
    ] as const) {
      await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
          value, value_bidx, created_at)
        VALUES (${uuidv7()}, ${A.tenantId}, ${c.c1.customerId}, 'phone', ${value},
          decode(md5(random()::text) || md5(random()::text), 'hex'), ${iso(ms)}::timestamptz)`);
    }
  });
}, 60_000);

describe('inbox list scope (4 cases)', () => {
  it('owner all sees every A conversation and none of B', async () => {
    const all = scope({ all: true });
    expect(await idsOf(A, access(A.user.owner, all, all))).toEqual(pick(...KEYS));
    expect(await idsOf(A, access(A.user.owner, all, all))).not.toContain(bConversation);
  });

  it('list rows carry the name of the conversation branch', async () => {
    const all = scope({ all: true });
    const { rows } = await list(A, access(A.user.owner, all, all));
    expect(rows.find((r) => r.id === c.c1.id)?.branchName).toBe(`Branch ${A.q1}`);
    expect(rows.find((r) => r.id === c.c5.id)?.branchName).toBe(`Branch ${A.q2}`);
  });
  it('keeps every name searchable, the spa-entered full name only with customer.view', async () => {
    const w = await seedWorld('Inbox name search');
    const made = await addConversations(w, [{ branch: 'q1', at: iso(1000), name: 'Tên Zalo' }]);
    const { id, customerId } = made[0]!;
    const noProfile = access(w.user.owner, scope({ all: true }), scope({ all: true }));
    const a = { ...noProfile, customerView: scope({ all: true }) };
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET full_name = 'Tên spa đặt' WHERE id = ${customerId}`),
    );
    expect(await idsOf(w, noProfile, { filters: { q: 'spa đặt' } })).toEqual([]);
    expect(await idsOf(w, a, { filters: { q: 'spa đặt' } })).toEqual([id]);
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET nickname = 'Tên gợi nhớ' WHERE id = ${customerId}`),
    );
    expect(await idsOf(w, a, { filters: { q: 'Tên gợi nhớ' } })).toEqual([id]);
    expect(await idsOf(w, a, { filters: { q: 'Tên Zalo' } })).toEqual([id]);
  });

  it('manager with branch q1 sees only q1', async () => {
    const q1 = scope({ branches: [A.q1] });
    expect(await idsOf(A, access(A.user.manager, q1, q1))).toEqual(
      pick('c1', 'c2', 'c3', 'c4', 'g1'),
    );
  });

  it('sale: own assigned (any branch) + q1 queue, never another Sale customer or a group', async () => {
    const sale = access(A.user.sale, scope({ assigned: true }), scope({ branches: [A.q1] }));
    expect(await idsOf(A, sale)).toEqual(pick('c1', 'c3', 'c4', 'c5'));
  });

  it('queue only (no chat.view) sees only q1 unassigned user threads', async () => {
    expect(await idsOf(A, access(A.user.sale, undefined, scope({ branches: [A.q1] })))).toEqual(
      pick('c3', 'c4'),
    );
  });

  it('detail: the same 404 out of scope, for B, a random UUID and a malformed id', async () => {
    const sale = access(A.user.sale, scope({ assigned: true }), scope({ branches: [A.q1] }));
    for (const id of [c.c2.id, c.g1.id, bConversation, uuidv7(), 'not-a-uuid']) {
      expect(await detailOrMiss(A.tenantId, sale, id), id).toBe('NOT_FOUND');
    }
    const found = await detailOrMiss(A.tenantId, sale, c.c1.id);
    expect(found).not.toBe('NOT_FOUND');
  });
});

// S35-01c: the list name rule (customerListName) on the chat list and detail: alias, else
// `<code> - <name>`, else name; full name and code only inside the caller's customer.view scope.
describe('inbox customer name', () => {
  type Names = { nickname?: string; code?: string; full?: string; display?: string };
  type Viewer = 'inScope' | 'noCustomerView' | 'outOfCustomerScope';
  let w!: World;
  let conv!: { id: string; customerId: string | null };

  beforeAll(async () => {
    w = await seedWorld('Inbox name rule');
    conv = (await addConversations(w, [{ branch: 'q1', at: iso(1000) }]))[0]!;
  }, 60_000);

  const setNames = (n: Names) =>
    withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET nickname = ${n.nickname ?? null},
        customer_code = ${n.code ?? null}, full_name = ${n.full ?? null},
        display_name = ${n.display ?? null} WHERE id = ${conv.customerId}`),
    );
  const viewer = (kind: Viewer): ConversationAccess => {
    const base = access(w.user.owner, scope({ all: true }), scope({ all: true }));
    if (kind === 'noCustomerView') return base;
    const customerView = kind === 'inScope' ? scope({ all: true }) : scope({ branches: [w.q2] });
    return { ...base, customerView };
  };
  /** The list row and the detail of the conversation, as one caller sees them. */
  async function shown(kind: Viewer, phone?: Scope) {
    const a = viewer(kind);
    const row = (await list(w, a, {}, phone)).rows.find((r) => r.id === conv.id)!;
    const detail = await withTenant(w.tenantId, (tx) =>
      findConversationDetail(tx, a, phone, conv.id, undefined),
    );
    return { row, detail };
  }
  async function expectNames(
    kind: Viewer,
    name: string | null,
    avatarName: string | null,
    phone?: Scope,
  ) {
    const { row, detail } = await shown(kind, phone);
    expect(row).toMatchObject({ name, avatarName });
    expect(detail).toMatchObject({ name, avatarName });
    return JSON.stringify([row, detail]);
  }

  const profile = { code: 'KH1', full: 'Nguyễn Thị Lan', display: 'Lan Zalo' };
  it.each<[string, Names, string | null, string | null]>([
    ['an alias', { nickname: 'Chị Lan VIP', ...profile }, 'Chị Lan VIP', 'Chị Lan VIP'],
    ['code and full name', profile, 'KH1 - Nguyễn Thị Lan', 'Nguyễn Thị Lan'],
    ['no full name', { code: 'KH1', display: 'Lan Zalo' }, 'KH1 - Lan Zalo', 'Lan Zalo'],
    ['a code only', { code: 'KH1' }, 'KH1', null],
    ['a blank full name and no code', { full: '   ', display: 'Lan Zalo' }, 'Lan Zalo', 'Lan Zalo'],
  ])('names a customer with %s', async (_case, names, name, avatarName) => {
    await setNames(names);
    await expectNames('inScope', name, avatarName);
  });

  it.each<Viewer>(['noCustomerView', 'outOfCustomerScope'])(
    'shows neither the code nor the full name to a caller with %s',
    async (kind) => {
      await setNames(profile);
      const body = await expectNames(kind, 'Lan Zalo', 'Lan Zalo');
      expect(body).not.toContain('KH1');
      expect(body).not.toContain('Nguyễn Thị Lan');
    },
  );

  it('drops the code and full name with the next query once customer.view is withdrawn', async () => {
    await setNames(profile);
    await expectNames('inScope', 'KH1 - Nguyễn Thị Lan', 'Nguyễn Thị Lan');
    await expectNames('noCustomerView', 'Lan Zalo', 'Lan Zalo');
  });

  it('masks a phone in the full name, never the code, without customer.phone.full', async () => {
    await setNames({ code: 'KH1', full: 'Lan 0912345678' });
    const body = await expectNames('inScope', 'KH1 - Lan 09xx xxx 678', 'Lan 09xx xxx 678');
    expect(body).not.toContain('0912345678');
    await expectNames('inScope', 'KH1 - Lan 0912345678', 'Lan 0912345678', scope({ all: true }));
  });

  it('cuts the label to 2000 code points', async () => {
    await setNames({ code: 'KH1', display: '😀'.repeat(2000) });
    await expectNames('inScope', `KH1 - ${'😀'.repeat(1994)}`, '😀'.repeat(2000));
  });

  it('a group keeps its group name, with no code', async () => {
    const all = scope({ all: true });
    const owner = { ...access(A.user.owner, all, all), customerView: all };
    const row = (await list(A, owner)).rows.find((r) => r.id === c.g1.id)!;
    expect(row).toMatchObject({ name: 'Nhóm Q1', avatarName: 'Nhóm Q1' });
  });
});

describe('inbox list filters', () => {
  const all = () => scope({ all: true });
  it('queue unassigned for the owner: only unassigned user threads', async () => {
    expect(
      await idsOf(A, access(A.user.owner, all(), all()), { filters: { queue: 'unassigned' } }),
    ).toEqual(pick('c3', 'c4', 'c6'));
  });

  it('queue exclude for the sale: only the chat.view part', async () => {
    const sale = access(A.user.sale, scope({ assigned: true }), scope({ branches: [A.q1] }));
    expect(await idsOf(A, sale, { filters: { queue: 'exclude' } })).toEqual(pick('c1', 'c5'));
  });

  it('channel account, status and branch filter narrow', async () => {
    const owner = access(A.user.owner, all(), all());
    expect(await idsOf(A, owner, { filters: { channelAccountId: A.ca2 } })).toEqual(
      pick('c5', 'c6', 'g2'),
    );
    expect(await idsOf(A, owner, { filters: { status: 'open' } })).toEqual(pick('c3'));
    expect(await idsOf(A, access(A.user.owner, all(), all(), [A.q2]))).toEqual(
      pick('c5', 'c6', 'g2'),
    );
  });

  it('a branch filter never widens a manager to q2', async () => {
    const q1 = scope({ branches: [A.q1] });
    expect(await idsOf(A, access(A.user.manager, q1, q1, [A.q2]))).toEqual([]);
  });

  it('rejects an invalid limit', async () => {
    for (const limit of [0, 51, 1.5]) {
      await expect(list(A, access(A.user.owner, all(), all()), { limit })).rejects.toBeInstanceOf(
        RangeError,
      );
    }
  });
});

describe('inbox text search (q)', () => {
  it('matches the shown name, case-insensitively and literally, inside the scope', async () => {
    const S = await seedWorld('Inbox search S');
    const rows = await addConversations(S, [
      { branch: 'q1', at: iso(10_000), name: 'Nguyễn Lan' },
      { branch: 'q1', at: iso(20_000), name: '100% Lan_Anh' },
      { branch: 'q1', at: iso(30_000), name: 'Nhóm Lan', group: true },
      { branch: 'q2', at: iso(40_000), name: 'Trần Lan' },
      { branch: 'q1', at: iso(50_000), name: 'Hoa 0912345678' },
    ]);
    const [a, b, g, other, withPhone] = rows.map((r) => r.id);
    const owner = access(S.user.owner, scope({ all: true }), scope({ all: true }));
    const ids = (q: string, a2 = owner) => idsOf(S, a2, { filters: { q } });
    expect(await ids('lan')).toEqual([a, b, g, other].sort());
    expect(await ids('nguyễn')).toEqual([a]);
    expect(await ids('%')).toEqual([b]); // a literal percent, not a wildcard
    expect(await ids('_a')).toEqual([b]); // a literal underscore
    expect(await ids('zzz')).toEqual([]);
    // Invariant 7: a query with a digit never matches on text whose phone the caller cannot see in full.
    expect(await ids('09123')).toEqual([]);
    expect(await ids('Hoa')).toEqual([withPhone]);
    const withFull = await list(S, owner, { filters: { q: '09123' } }, scope({ all: true }));
    expect(withFull.rows.map((r) => r.id)).toEqual([withPhone]);
    const q1 = scope({ branches: [S.q1] });
    expect(await ids('lan', access(S.user.manager, q1, q1))).toEqual([a, b, g].sort());
  });
});

describe('inbox cursor pagination', () => {
  it('pages of 2 return the full ordered list, ties and 1 µs differences included', async () => {
    const C = await seedWorld('Inbox cursor C');
    const at = iso(60_000).slice(0, 19);
    const made = await addConversations(C, [
      { branch: 'q1', at: `${at}.000000Z` },
      { branch: 'q1', at: `${at}.000000Z` },
      { branch: 'q1', at: iso(1000) },
      { branch: 'q2', at: iso(2000) },
      { branch: 'q2', at: iso(3000) },
      { branch: 'q1', at: iso(4000) },
      { branch: 'q1', at: iso(5000) },
    ]);
    // Date cannot carry microseconds: set the two 1 µs apart rows in SQL.
    const [tieA, tieB, micro1, micro2] = made.map((m) => m.id);
    await withTenant(C.tenantId, async (tx) => {
      for (const [id, suffix] of [
        [micro1!, '000001'],
        [micro2!, '000002'],
      ]) {
        await tx.execute(sql`UPDATE conversations
          SET last_message_at = ${`${at}.${suffix}Z`}::timestamptz WHERE id = ${id}`);
      }
    });
    const owner = access(C.user.owner, scope({ all: true }), scope({ all: true }));
    const full = (await list(C, owner)).rows.map((r) => r.id);
    expect(full).toHaveLength(7);
    expect(full.slice(0, 4)).toEqual([micro2, micro1, ...[tieA!, tieB!].sort().reverse()]);
    const paged: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const after = cursor === null ? undefined : decodeInboxCursor(cursor);
      if (cursor !== null) expect(after).toBeDefined();
      const page = await list(C, owner, { limit: 2, ...(after ? { after } : {}) });
      paged.push(...page.rows.map((r) => r.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(4);
    expect(paged).toEqual(full);
    expect(new Set(paged).size).toBe(7);
  });
});

describe('unread count and unassigned counter', () => {
  it('counts the user own unread inbound messages, capped at 100', async () => {
    const D = await seedWorld('Inbox unread D');
    const [u1, u2] = (
      await addConversations(D, [
        { branch: 'q1', at: iso(10_000) },
        { branch: 'q1', at: iso(20_000) },
      ])
    ).map((m) => m.id);
    await withTenant(D.tenantId, async (tx) => {
      await addMessages(tx, D, u1!, 'inbound', 3, 0);
      await addMessages(tx, D, u1!, 'outbound', 2, 0);
      await addMessages(tx, D, u2!, 'inbound', 105, 0);
      // A recalled inbound message (sent at +11 s) is never unread.
      await addMessages(tx, D, u1!, 'inbound', 1, 10_000);
      await tx.execute(sql`UPDATE messages SET recalled_at = now()
        WHERE conversation_id = ${u1} AND sent_at = ${iso(11_000)}::timestamptz`);
      // Read up to the 2nd inbound message (sent at +2 s): only the 3rd stays unread.
      await tx.execute(sql`INSERT INTO conversation_reads (tenant_id, conversation_id, user_id,
          last_read_at) VALUES (${D.tenantId}, ${u1}, ${D.user.manager}, ${iso(2000)}::timestamptz)`);
    });
    // Merged messages are always outbound other_device (CHECK messages_merge_other_device), so
    // no inbound merged row can exist to seed; the filter is covered by the SQL shape only.
    const all = scope({ all: true });
    const unread = async (userId: string, id: string) =>
      (
        await withTenant(D.tenantId, (tx) =>
          findConversationDetail(tx, access(userId, all, all), undefined, id, undefined),
        )
      ).unreadCount;
    expect(await unread(D.user.owner, u1!)).toBe(3);
    expect(await unread(D.user.manager, u1!)).toBe(1);
    expect(await unread(D.user.owner, u2!)).toBe(100);
    const rows = (await list(D, access(D.user.owner, all, all))).rows;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.unreadCount]))).toEqual({
      [u1!]: 3,
      [u2!]: 100,
    });
    // S3-17a; US-INB-17; brainstorm §3.1: the unread filter shares unreadCount's condition
    // (unreadMessageWhere): it keeps exactly the rows whose count is above 0, per user.
    for (const userId of [D.user.owner, D.user.manager, D.user.sale]) {
      const a = access(userId, all, all);
      const counted = (await list(D, a)).rows.filter((r) => r.unreadCount > 0).map((r) => r.id);
      expect(await idsOf(D, a, { filters: { unread: true } })).toEqual(counted.sort());
    }
    // Read every message: the manager's unread filter is now empty, the owner's is unchanged.
    await withTenant(D.tenantId, (tx) =>
      tx.execute(sql`UPDATE conversation_reads SET last_read_at = ${iso(60_000)}::timestamptz
        WHERE conversation_id = ${u1} AND user_id = ${D.user.manager}`),
    );
    expect(await idsOf(D, access(D.user.manager, all, all), { filters: { unread: true } })).toEqual(
      [u2!],
    );
    expect(await unread(D.user.manager, u1!)).toBe(0);
    expect(await idsOf(D, access(D.user.owner, all, all), { filters: { unread: true } })).toEqual(
      [u1!, u2!].sort(),
    );
  });

  it('countUnassigned follows the scope and stops at 100', async () => {
    const all = scope({ all: true });
    const count = (w: World, a: ConversationAccess) =>
      withTenant(w.tenantId, (tx) => countUnassigned(tx, a));
    expect(await count(A, access(A.user.owner, all, all))).toBe(3);
    expect(
      await count(A, access(A.user.sale, scope({ assigned: true }), scope({ branches: [A.q1] }))),
    ).toBe(2);
    const E = await seedWorld('Inbox counter E');
    await addConversations(
      E,
      Array.from({ length: 105 }, (_, i) => ({ branch: 'q1' as const, at: iso(i * 1000) })),
    );
    expect(await count(E, access(E.user.owner, all, all))).toBe(100);
  }, 60_000);
});

describe('phone flag and detail', () => {
  const flags = async (userId: string, phone: Scope | undefined) => {
    const all = scope({ all: true });
    const rows = (await list(A, access(userId, all, all), {}, phone)).rows;
    return Object.fromEntries(rows.map((r) => [r.id, r.phoneFull]));
  };
  const expectFlags = (got: Record<string, boolean>, trueKeys: Key[]) =>
    expect(got).toEqual(Object.fromEntries(KEYS.map((k) => [c[k].id, trueKeys.includes(k)])));

  it('primary branch, assignee, none and all', async () => {
    expectFlags(await flags(A.user.owner, scope({ branches: [A.q1] })), ['c1', 'c2', 'c3', 'c4']);
    expectFlags(await flags(A.user.sale, scope({ assigned: true })), ['c1', 'c5']);
    expectFlags(await flags(A.user.tech, scope({ assigned: true })), ['c4']);
    expectFlags(await flags(A.user.owner, undefined), []);
    expectFlags(await flags(A.user.owner, scope({ all: true })), [...KEYS]);
  });

  it('detail returns the earliest phone identity, names, branch and account', async () => {
    const owner = access(A.user.owner, scope({ all: true }), scope({ all: true }));
    const d = await withTenant(A.tenantId, (tx) =>
      findConversationDetail(tx, owner, scope({ all: true }), c.c1.id, undefined),
    );
    expect(d).toMatchObject({
      id: c.c1.id,
      customerId: c.c1.customerId,
      name: 'Lan',
      phone: '+84911111111',
      phoneFull: true,
      customerOptedOut: false,
      branchName: `Branch ${A.q1}`,
      channelAccountId: A.ca1,
      channelAccountDisplayName: null,
    });
    expect(Date.parse(d.statusAt)).toBe(Date.parse(iso(1000)));
    const none = await withTenant(A.tenantId, (tx) =>
      findConversationDetail(tx, owner, undefined, c.c3.id, undefined),
    );
    expect(none.phone).toBeNull();
    const group = await withTenant(A.tenantId, (tx) =>
      findConversationDetail(tx, owner, undefined, c.g1.id, undefined),
    );
    expect(group).toMatchObject({
      name: 'Nhóm Q1',
      customerId: null,
      customerOptedOut: false,
      phone: null,
      phoneFull: false,
    });
  });

  it.each(['without a branch', 'merged'] as const)(
    'keeps the conversation customer when its profile is %s',
    async (state) => {
      const owner = access(A.user.owner, scope({ all: true }), scope({ all: true }));
      const rollback = new Error('rollback');
      await expect(
        withTenant(A.tenantId, async (tx) => {
          // S15-07: every fixture customer is already without a branch; only `merged` changes it.
          if (state === 'merged')
            await tx
              .update(customers)
              .set({ mergedIntoId: c.c2.customerId!, mergedAt: new Date() })
              .where(sql`${customers.id} = ${c.c1.customerId}`);
          const detail = await findConversationDetail(tx, owner, undefined, c.c1.id, undefined);
          expect(detail).toMatchObject({
            id: c.c1.id,
            customerId: c.c1.customerId,
            name: 'Lan',
            branchId: A.q1,
            branchName: `Branch ${A.q1}`,
          });
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    },
  );

  it('detail flags customerOptedOut for a direct and a merged-profile opt-out', async () => {
    const owner = access(A.user.owner, scope({ all: true }), scope({ all: true }));
    const rollback = new Error('rollback');
    const optOut = (customerId: string) => sql`INSERT INTO opt_outs (tenant_id, customer_id,
        status, source, changed_by, changed_at)
      VALUES (${A.tenantId}, ${customerId}, 'opted_out', 'staff', ${A.user.owner}, now())`;
    const flag = async (tx: Tx) =>
      (await findConversationDetail(tx, owner, scope({ all: true }), c.c1.id, undefined))
        .customerOptedOut;
    // Each case rolls back so the shared world keeps no opt-out row.
    await expect(
      withTenant(A.tenantId, async (tx) => {
        await tx.execute(optOut(c.c1.customerId!));
        expect(await flag(tx)).toBe(true);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    await expect(
      withTenant(A.tenantId, async (tx) => {
        const merged = uuidv7();
        await tx.execute(sql`INSERT INTO customers (id, tenant_id, source,
            merged_into_id, merged_at)
          VALUES (${merged}, ${A.tenantId}, 'manual', ${c.c1.customerId}, now())`);
        expect(await flag(tx)).toBe(false);
        await tx.execute(optOut(merged));
        expect(await flag(tx)).toBe(true);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await withTenant(A.tenantId, flag)).toBe(false);
  });

  it('never returns the seeded thread ids', async () => {
    const owner = access(A.user.owner, scope({ all: true }), scope({ all: true }));
    const text = JSON.stringify([
      await list(A, owner),
      ...(await Promise.all(KEYS.map((k) => detailOrMiss(A.tenantId, owner, c[k].id)))),
    ]);
    for (const threadId of threadIds) expect(text).not.toContain(threadId);
  });
});

// S2-17a (brainstorm D3): display flags of the detail. canSend uses the send route's predicate
// (sendScopeWhere: chat.send, or the unassigned queue of the queue reach since S3-06a; no branch
// filter); the row is still found through chat.view ∪ chat.queue.
describe('detail canSend and removed', () => {
  const flagsOf = async (
    w: World,
    a: ConversationAccess,
    send: Scope | undefined,
    id: string,
    queueReach?: Scope,
  ) => {
    const d = await withTenant(w.tenantId, (tx) =>
      findConversationDetail(tx, a, undefined, id, send, queueReach),
    );
    return { canSend: d.canSend, removed: d.channelAccountRemoved };
  };
  const all = () => scope({ all: true });
  const q1 = () => scope({ branches: [A.q1] });
  const q2 = () => scope({ branches: [A.q2] });
  const assigned = () => scope({ assigned: true });
  const none = () => undefined;
  const owner = () => access(A.user.owner, all(), all());
  const manager = () => access(A.user.manager, q1(), q1());
  const sale = () => access(A.user.sale, assigned(), q1());

  it.each([
    ['owner chat.send all, user thread', owner, all, 'c1', true],
    ['owner chat.send all, group', owner, all, 'g1', true],
    ['manager chat.send branch q1, q1 thread', manager, q1, 'c3', true],
    ['manager chat.send branch q2 only, q1 thread', manager, q2, 'c1', false],
    ['sale chat.send assigned, own customer', sale, assigned, 'c1', true],
    ['sale chat.send assigned, q1 queue thread', sale, assigned, 'c3', false],
    ['no chat.send', owner, none, 'c1', false],
  ] as const)('%s', async (_name, accessOf, sendOf, key, expected) => {
    const got = await flagsOf(A, accessOf(), sendOf(), c[key].id);
    expect(got).toEqual({ canSend: expected, removed: false });
  });

  // S3-06a (permissions.md §7.1 item 2d): the queue reach opens sending into the unassigned queue.
  it.each([
    ['sale chat.send assigned + queue reach q1, q1 queue thread', sale, assigned, 'c3', q1, true],
    ['sale chat.send assigned + queue reach q2, q1 queue thread', sale, assigned, 'c3', q2, false],
    ['sale chat.send assigned + queue reach q1, own customer', sale, assigned, 'c1', q1, true],
    ['no chat.send, queue reach q1, q1 queue thread', sale, none, 'c3', q1, false],
  ] as const)('%s', async (_name, accessOf, sendOf, key, reachOf, expected) => {
    const got = await flagsOf(A, accessOf(), sendOf(), c[key].id, reachOf());
    expect(got).toEqual({ canSend: expected, removed: false });
  });

  it('still 404 out of the view scope even when chat.send would cover it', async () => {
    await expect(flagsOf(A, manager(), all(), c.c5.id)).rejects.toThrow(AppException);
  });

  it('removed is true only for conversations of a removed account', async () => {
    const F = await seedWorld('Inbox removed F');
    const [onRemoved, onActive] = (
      await addConversations(F, [
        { branch: 'q1', at: iso(1000) },
        { branch: 'q2', at: iso(2000) },
      ])
    ).map((m) => m.id);
    expect(await withTenant(F.tenantId, (tx) => markChannelAccountRemoved(tx, F.ca1))).toBe(1);
    const fOwner = access(F.user.owner, all(), all());
    expect(await flagsOf(F, fOwner, all(), onRemoved!)).toEqual({ canSend: true, removed: true });
    expect(await flagsOf(F, fOwner, all(), onActive!)).toEqual({ canSend: true, removed: false });
  });
});

// S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2: DB clock, inclusive boundary.
it('SLA includes equality and excludes one microsecond before the deadline', async () => {
  const w = await seedWorld('Inbox SLA boundary');
  const made = await addConversations(w, [
    { branch: 'q1', at: iso(1000) },
    { branch: 'q1', at: iso(2000) },
  ]);
  await withTenant(w.tenantId, async (tx) => {
    await tx.execute(sql`UPDATE conversations SET awaiting_reply_since = now() - interval '15 minutes'
      + CASE WHEN id = ${made[1]!.id} THEN interval '1 microsecond' ELSE interval '0' END`);
    const a = access(w.user.owner, scope({ all: true }));
    const options = { filters: { sla: 'overdue' as const }, limit: 50, slaMinutes: 15 };
    const overdue = await listConversations(tx, a, undefined, options);
    expect(overdue.rows.map((r) => r.id)).toEqual([made[0]!.id]);
    expect(overdue.rows[0]!.slaOverdue).toBe(true);
    const all = await listConversations(tx, a, undefined, { ...options, filters: {} });
    expect(all.rows.find((r) => r.id === made[1]!.id)?.slaOverdue).toBe(false);
    expect(
      (await listConversations(tx, a, undefined, { ...options, slaMinutes: null })).rows,
    ).toEqual([]);
  });
});
