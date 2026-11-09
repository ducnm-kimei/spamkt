// S3-08b: quick reply management over HTTP (Compose only; US-INB-13; permissions.md §5, §7.1 item
// 2f, §8; CLAUDE.md invariants 1, 2, 3, 6, 8). Four permission cases per route with the real system
// roles, whole-spa replies need tenant.settings (403), a branch reply needs chat.assign over that
// active branch (else the same 404), the list is the whole spa plus the branches of chat.send ∪
// chat.assign with canEdit (S3-08c), case-insensitive titles per place (409), at most 200 per
// tenant under two concurrent creates (409), optimistic version (409, identical edit writes
// nothing), body validation, one quick_reply.changed audit per change, and the title/body never in
// the API log, an audit row or an outbox payload.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { type QuickReply, quickReplyListSchema, quickReplySchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  signedIn,
  type Server,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const hostA = `qr-a-${uuidv7()}.spa.localhost`;
const hostL = `qr-l-${uuidv7()}.spa.localhost`;
const MARKER = `Bi mat ${uuidv7()}`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let tl: string;
let B: string;
let C: string;
let D: string;
let T2: string;
type Key = 'owner' | 'mgrB' | 'mgrC' | 'saleB' | 'ktvB' | 'noRole' | 'ownerT2' | 'ownerL';
let u: Record<Key, SignedIn>;
let foreignReply: string;

const hostOf = (key: Key) => (key === 'ownerL' ? hostL : hostA);
async function call(method: string, path: string, key: Key, body?: unknown) {
  return send(server.port, method, `${hostOf(key)}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${u[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
let seq = 0;
const title = (prefix = 'Mau') => `${prefix} ${++seq} ${uuidv7().slice(-6)}`;
const create = (key: Key, body: unknown) => call('POST', '/quick-replies', key, body);
const patch = (key: Key, id: string, body: unknown) =>
  call('PATCH', `/quick-replies/${id}`, key, body);
const remove = (key: Key, id: string) => call('DELETE', `/quick-replies/${id}`, key);
async function created(key: Key, branchId: string | null, t = title(), body = 'Chao {ten_khach}') {
  const reply = await create(key, { branchId, title: t, body });
  expect(reply.status).toBe(201);
  return quickReplySchema.parse(json(reply.text));
}
async function listOf(key: Key): Promise<QuickReply[]> {
  const reply = await call('GET', '/quick-replies', key);
  expect(reply.status).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return quickReplyListSchema.parse(json(reply.text)).items;
}

function problemOf(text: string) {
  const problem = json(text);
  delete problem.requestId;
  delete problem.instance;
  return problem;
}
function sameMisses(replies: { status: number; text: string }[]) {
  for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const reply of replies) expect(problemOf(reply.text)).toEqual(first);
}
const tenantRows = <T extends Record<string, unknown>>(
  tenantId: string,
  query: ReturnType<typeof sql>,
) => withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const auditsOf = (objectId: string) =>
  tenantRows<{ before: unknown; after: unknown; actorId: string }>(
    ta,
    sql`SELECT before, after, actor_id AS "actorId" FROM audit_logs
      WHERE object_id = ${objectId} AND action = 'quick_reply.changed'`,
  );
const fieldsOf = (rows: { before: unknown; after: unknown }[]) =>
  rows.flatMap((r) => [r.before, r.after].filter((v) => v !== null));

async function branch(tenantId: string, name: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) => tx.insert(branches).values({ id, tenantId, name }));
  return id;
}
/** A reply written as the schema owner (other tenant, limit fixture). */
async function fixtureReply(tenantId: string, createdBy: string, t: string, branchId?: string) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      `INSERT INTO quick_replies (id, tenant_id, branch_id, title, body, created_by)
        VALUES ($1, $2, $3, $4, 'Noi dung', $5)`,
      [id, tenantId, branchId ?? null, t, createdBy],
    ),
  );
  return id;
}

beforeAll(async () => {
  ta = await createTestTenant(`QR A ${uuidv7()}`);
  tb = await createTestTenant(`QR B ${uuidv7()}`);
  tl = await createTestTenant(`QR L ${uuidv7()}`);
  const tenantOf: Record<Key, string> = {
    owner: ta,
    mgrB: ta,
    mgrC: ta,
    saleB: ta,
    ktvB: ta,
    noRole: ta,
    ownerT2: tb,
    ownerL: tl,
  };
  const entries: [Key, SignedIn][] = [];
  for (const key of Object.keys(tenantOf) as Key[]) {
    entries.push([key, await signedIn(tenantOf[key], `Nhan Vien ${key} ${uuidv7()}`)]);
  }
  u = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [B, C] = [await branch(ta, 'QR B'), await branch(ta, 'QR C')];
  D = uuidv7();
  await asOwnerTenant(ta, (client) =>
    client.query(
      "INSERT INTO branches (id, tenant_id, name, status, archived_at) VALUES ($1, $2, 'QR D', 'archived', now())",
      [D, ta],
    ),
  );
  T2 = await branch(tb, 'QR T2');
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['mgrC', ids.manager, C],
      ['saleB', ids.sale, B],
      ['ktvB', ids.technician, B],
    ];
    for (const [key, roleId, branchId] of plan) {
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: u[key].userId, roleId, branchId });
    }
  });
  for (const [tenantId, key] of [
    [tb, 'ownerT2'],
    [tl, 'ownerL'],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      const ids = await seedSystemRoles(tx, tenantId);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId, userId: u[key].userId, roleId: ids.owner, branchId: null });
    });
  }
  foreignReply = await fixtureReply(tb, u.ownerT2.userId, `Ngoai ${uuidv7()}`, T2);
  const destination = { write: (line: string) => void logs.push(line) };
  const app = await createApp(config, createLogger('debug', destination), [], {
    tenantResolver: {
      resolve: async (req) => {
        const host = req.headers.host ?? '';
        if (host.startsWith(hostA)) return ta;
        if (host.startsWith(hostL)) return tl;
        throw new Error('UNKNOWN_TEST_HOST');
      },
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /quick-replies', () => {
  it('four cases: 200 with chat.send, 403 without, no reply of another tenant', async () => {
    for (const key of ['owner', 'mgrB', 'saleB', 'ktvB'] as const) await listOf(key);
    expect(codeOf(await call('GET', '/quick-replies', 'noRole'))).toBe('403 PERMISSION_DENIED');
    const ids = (await listOf('owner')).map((r) => r.id);
    expect(ids).not.toContain(foreignReply);
  });

  it('whole spa + the branches of chat.send ∪ chat.assign, canEdit, whole spa first by title', async () => {
    const tag = uuidv7().slice(-8);
    const spaB = await created('owner', null, `${tag} B`);
    const spaA = await created('owner', null, `${tag} a`);
    const inB = await created('mgrB', B, `${tag} c`);
    const inC = await created('mgrC', C, `${tag} d`);
    const mine = (items: QuickReply[]) => items.filter((r) => r.title.startsWith(tag));
    expect(mine(await listOf('saleB')).map((r) => r.id)).toEqual([spaA.id, spaB.id]);
    expect(mine(await listOf('ktvB')).map((r) => r.id)).toEqual([spaA.id, spaB.id]);
    const mgr = mine(await listOf('mgrB'));
    expect(mgr.map((r) => [r.id, r.canEdit])).toEqual([
      [spaA.id, false],
      [spaB.id, false],
      [inB.id, true],
    ]);
    const owner = mine(await listOf('owner'));
    expect(owner.map((r) => [r.id, r.canEdit])).toEqual([
      [spaA.id, true],
      [spaB.id, true],
      [inB.id, true],
      [inC.id, true],
    ]);
    expect(owner[2]).toEqual({ ...inB, canEdit: true });
    const all = await listOf('owner');
    const firstBranch = all.findIndex((r) => r.branchId !== null);
    expect(all.slice(firstBranch).every((r) => r.branchId !== null)).toBe(true);
  });
});

describe('POST /quick-replies', () => {
  it('four cases: 201 at an own branch, 403 without chat.assign, 404 other branch / tenant', async () => {
    const reply = await create('mgrB', { branchId: B, title: title(), body: 'Chao {ten_khach}' });
    expect(reply.status).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    const made = quickReplySchema.parse(json(reply.text));
    expect(made).toMatchObject({
      branchId: B,
      body: 'Chao {ten_khach}',
      version: 1,
      canEdit: true,
    });
    for (const key of ['saleB', 'ktvB', 'noRole'] as const) {
      const denied = await create(key, { branchId: B, title: title(), body: 'x' });
      expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    }
    sameMisses([
      await create('mgrB', { branchId: C, title: title(), body: 'x' }),
      await create('mgrB', { branchId: T2, title: title(), body: 'x' }),
      await create('owner', { branchId: T2, title: title(), body: 'x' }),
      await create('owner', { branchId: uuidv7(), title: title(), body: 'x' }),
      await create('owner', { branchId: D, title: title(), body: 'x' }),
    ]);
  });

  it('whole spa: 201 for the owner, 403 for a manager (tenant.settings)', async () => {
    const spa = await created('owner', null);
    expect(spa).toMatchObject({ branchId: null, canEdit: true });
    const denied = await create('mgrB', { branchId: null, title: title(), body: 'x' });
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
  });

  it('a title is unique per place, case-insensitively (409 QUICK_REPLY_TITLE_TAKEN)', async () => {
    const t = `Chao ${uuidv7()}`;
    await created('mgrB', B, t);
    const again = await create('mgrB', { branchId: B, title: t.toUpperCase(), body: 'x' });
    expect(codeOf(again)).toBe('409 QUICK_REPLY_TITLE_TAKEN');
    await created('owner', null, t);
    await created('owner', C, t);
    const other = await created('mgrB', B);
    expect(codeOf(await patch('mgrB', other.id, { version: 1, title: t }))).toBe(
      '409 QUICK_REPLY_TITLE_TAKEN',
    );
  });

  it.each([
    ['no branchId', { title: 'x', body: 'y' }],
    ['a 101 code point title', { branchId: null, title: '😀'.repeat(101), body: 'y' }],
    ['a 2001 code point body', { branchId: null, title: 'x', body: 'a'.repeat(2001) }],
    ['a blank title', { branchId: null, title: '   ', body: 'y' }],
    ['a NUL', { branchId: null, title: 'x', body: 'a\u0000b' }],
    ['an extra field', { branchId: null, title: 'x', body: 'y', version: 1 }],
  ])('400 BAD_REQUEST: %s', async (_name, body) => {
    expect(codeOf(await create('owner', body))).toBe('400 BAD_REQUEST');
  });

  it('at most 200 per tenant: two concurrent creates at 199, one wins', async () => {
    for (let i = 0; i < 199; i++) await fixtureReply(tl, u.ownerL.userId, `Gioi han ${i}`);
    const replies = await Promise.all([
      create('ownerL', { branchId: null, title: title(), body: 'x' }),
      create('ownerL', { branchId: null, title: title(), body: 'x' }),
    ]);
    expect(replies.map(codeOf).sort()).toEqual(['201', '409 QUICK_REPLY_LIMIT_REACHED']);
    const [{ n }] = (await tenantRows<{ n: number }>(
      tl,
      sql`SELECT count(*)::int AS "n" FROM quick_replies`,
    )) as [{ n: number }];
    expect(n).toBe(200);
    const late = await create('ownerL', { branchId: null, title: title(), body: 'x' });
    expect(codeOf(late)).toBe('409 QUICK_REPLY_LIMIT_REACHED');
  });
});

describe('PATCH /quick-replies/:id', () => {
  it('four cases: 200 at an own branch, 403 without chat.assign, 404 other branch / tenant', async () => {
    const mine = await created('mgrB', B);
    const inC = await created('mgrC', C);
    const reply = await patch('mgrB', mine.id, { version: 1, title: 'Doi ten', body: 'Moi' });
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(quickReplySchema.parse(json(reply.text))).toMatchObject({
      id: mine.id,
      title: 'Doi ten',
      body: 'Moi',
      version: 2,
    });
    expect(codeOf(await patch('saleB', mine.id, { version: 2, body: 'x' }))).toBe(
      '403 PERMISSION_DENIED',
    );
    sameMisses([
      await patch('mgrB', inC.id, { version: 1, body: 'x' }),
      await patch('mgrB', foreignReply, { version: 1, body: 'x' }),
      await patch('owner', foreignReply, { version: 1, body: 'x' }),
      await patch('owner', uuidv7(), { version: 1, body: 'x' }),
      await patch('owner', 'not-a-uuid', { version: 1, body: 'x' }),
    ]);
  });

  it('a whole-spa reply needs tenant.settings (403 for a manager)', async () => {
    const spa = await created('owner', null);
    expect(codeOf(await patch('mgrB', spa.id, { version: 1, body: 'x' }))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect((await patch('owner', spa.id, { version: 1, body: 'x' })).status).toBe(200);
  });

  it('a stale version is 409 VERSION_CONFLICT; an identical edit is 200 with nothing written', async () => {
    const made = await created('mgrB', B, title(), 'Giu nguyen');
    expect((await patch('mgrB', made.id, { version: 1, body: 'Lan 2' })).status).toBe(200);
    expect(codeOf(await patch('mgrB', made.id, { version: 1, body: 'Lan 3' }))).toBe(
      '409 VERSION_CONFLICT',
    );
    const before = await auditsOf(made.id);
    const same = await patch('mgrB', made.id, { version: 2, title: made.title, body: 'Lan 2' });
    expect(same.status).toBe(200);
    expect(quickReplySchema.parse(json(same.text)).version).toBe(2);
    expect(await auditsOf(made.id)).toHaveLength(before.length);
  });

  it.each([
    ['a branchId', { version: 1, branchId: null, title: 'x' }],
    ['only a version', { version: 1 }],
    ['no version', { title: 'x' }],
    ['a blank body', { version: 1, body: ' ' }],
  ])('400 BAD_REQUEST: %s', async (_name, body) => {
    const made = await created('mgrB', B);
    expect(codeOf(await patch('mgrB', made.id, body))).toBe('400 BAD_REQUEST');
  });
});

describe('DELETE /quick-replies/:id', () => {
  it('four cases: 204 at an own branch, 403 without chat.assign, 404 other branch / tenant', async () => {
    const mine = await created('mgrB', B);
    const inC = await created('mgrC', C);
    expect(codeOf(await remove('saleB', mine.id))).toBe('403 PERMISSION_DENIED');
    sameMisses([
      await remove('mgrB', inC.id),
      await remove('mgrB', foreignReply),
      await remove('owner', foreignReply),
      await remove('owner', 'not-a-uuid'),
    ]);
    const ok = await remove('mgrB', mine.id);
    expect(ok.status).toBe(204);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(codeOf(await remove('mgrB', mine.id))).toBe('404 NOT_FOUND');
    const left = await tenantRows(ta, sql`SELECT 1 FROM quick_replies WHERE id = ${mine.id}::uuid`);
    expect(left).toHaveLength(0);
  });

  it('a whole-spa reply needs tenant.settings (403 for a manager)', async () => {
    const spa = await created('owner', null);
    expect(codeOf(await remove('mgrB', spa.id))).toBe('403 PERMISSION_DENIED');
    expect((await remove('owner', spa.id)).status).toBe(204);
  });
});

describe('audit and leaks', () => {
  it('one quick_reply.changed per change with action and branchId only', async () => {
    const made = await created('mgrB', B);
    expect((await patch('mgrB', made.id, { version: 1, body: 'Sua' })).status).toBe(200);
    expect((await remove('mgrB', made.id)).status).toBe(204);
    const rows = await auditsOf(made.id);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.actorId).toBe(u.mgrB.userId);
    expect(fieldsOf(rows)).toEqual(
      expect.arrayContaining([
        { action: 'created', branchId: B },
        { action: 'updated', branchId: B },
        { action: 'deleted', branchId: B },
      ]),
    );
    expect(fieldsOf(rows)).toHaveLength(3);
    const spa = await created('owner', null);
    expect(fieldsOf(await auditsOf(spa.id))).toEqual([{ action: 'created', branchId: null }]);
  });

  it('the title and body are in no log line, audit row or outbox payload', async () => {
    const made = await created('mgrB', B, MARKER, `Noi dung ${MARKER}`);
    await listOf('mgrB');
    await patch('mgrB', made.id, { version: 1, body: `Sua ${MARKER}` });
    await create('mgrB', { branchId: B, title: MARKER, body: MARKER });
    expect((await remove('mgrB', made.id)).status).toBe(204);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain(MARKER);
    const audits = await tenantRows<{ row: string }>(
      ta,
      sql`SELECT concat(before::text, after::text) AS "row" FROM audit_logs`,
    );
    expect(audits.length).toBeGreaterThan(0);
    for (const row of audits) expect(row.row).not.toContain(MARKER);
    const payloads = await tenantRows<{ row: string }>(
      ta,
      sql`SELECT payload::text AS "row" FROM outbox_events`,
    );
    for (const row of payloads) expect(row.row).not.toContain(MARKER);
  });
});
