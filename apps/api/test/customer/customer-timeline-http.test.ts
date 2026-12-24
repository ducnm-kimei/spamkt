// S3-13a (US-CUS-07; brainstorm §3; CLAUDE.md invariants 1, 2, 7, 10): GET /customers/:id/timeline
// over real HTTP, spa_app under RLS, permissions reloaded per call. Customer notes are seeded with
// SQL as spa_app (no write API yet). Four cases (customer.view in scope 200, without it 403, out of
// scope / another tenant / malformed the same 404), a merged id followed one step, deleted notes
// left out, phones always masked (customer.phone.full included), a stable cursor over 35 notes
// written at one instant, the kinds filter, and no write of any kind. No external service.
// S3-13b: assignee events, merges, consents and profile changes (tier/stage/tag, read from the
// audit log), made through the real routes where one exists (consents: SQL as spa_app); the
// merged profile's events on the kept timeline, a tie of two kinds at one instant, masked tag and
// staff names, and no item for any other audited action.
// S3-13c: conversation days (messages grouped per conversation and Vietnam day) and internal
// notes, each filtered per conversation by the inbox predicate with the chat.view scope only
// (chat.queue alone opens neither kind: the inbox answers 403 on its notes and message page);
// messages seeded with SQL as spa_app at fixed instants of next month (a partition that exists),
// internal notes through the real routes; recalled, non-text and merged messages, a deleted
// note, masked phones (a phone across the 200th code point of a preview included), a tie of four
// kinds at one instant, and day groups paged while one grows.
// S3-13d: clinical items (notes, photos, profiles seeded with SQL as spa_app) are title only, for
// customer.clinical.view covering the customer (a merged profile's rows included); no other field,
// no ciphertext, storage key, note kind or author in the body, no consent needed, no view logged.
import { randomBytes, randomInt } from 'node:crypto';
import {
  customerDetailSchema,
  customerTimelinePageSchema,
  maskPhonesInText,
  type TimelineItem,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { codeOf, json, type SignedIn, signedIn } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_FORMS,
  PHONE_SALE,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const PHONE_NOTE = 'Gọi 0912 345 678 nhé';
const PHONE_NOTE_RAW = 'Hoặc gọi 0987654321';
const DELETED = `Da xoa ${uuidv7()}`;
const notes = {} as Record<
  | 'kB'
  | 'kSale'
  | 'kMerged'
  | 'kC'
  | 'phoneB'
  | 'phoneSale'
  | 'rawSale'
  | 'deleted'
  | 'wide'
  | 'byPhone',
  string
>;
let paged: string;
const pagedNotes: string[] = [];
let baseline: { audits: number; outbox: number };

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const WIDE = '\u{1F600}'.repeat(2001); // 2001 code points, 4002 UTF-16 units
const PHONE_AUTHOR = 'Le Van 0912 345 678';
async function note(customerId: string, body: string, author = w.actors.owner.userId) {
  const id = uuidv7();
  await inTenant(sql`INSERT INTO customer_notes (id, tenant_id, customer_id, author_user_id, body)
    VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${author}::uuid, ${body})`);
  return id;
}
const counts = async () =>
  (
    await inTenant<{ audits: number; outbox: number }>(sql`SELECT
      (SELECT count(*) FROM audit_logs)::int AS audits,
      (SELECT count(*) FROM outbox_events)::int AS outbox`)
  )[0]!;
const get = (key: Key, id: string, query = '') =>
  request(w, key, 'GET', `/customers/${id}/timeline${query}`);
async function page(key: Key, id: string, query = '') {
  const reply = await get(key, id, query);
  expect(reply.status, reply.text).toBe(200);
  return { text: reply.text, ...customerTimelinePageSchema.parse(json(reply.text)) };
}
const noteIds = (items: readonly TimelineItem[]) =>
  items.filter((i) => i.kind === 'customer_note').map((i) => i.id);

beforeAll(async () => {
  w = await buildProfileWorld('customer-timeline');
  notes.kB = await note(w.k.kB, 'Khach thich tra gung');
  notes.kSale = await note(w.k.kSale, 'Khach cua sale');
  notes.kMerged = await note(w.k.kMerged, 'Ghi chu tren ho so da gop');
  notes.kC = await note(w.k.kC, 'Khach co so C');
  notes.phoneB = await note(w.k.kB, PHONE_NOTE);
  notes.phoneSale = await note(w.k.kSale, PHONE_NOTE);
  notes.rawSale = await note(w.k.kSale, PHONE_NOTE_RAW);
  notes.deleted = await note(w.k.kB, DELETED);
  notes.wide = await note(w.k.kB, WIDE);
  // An author whose name holds a phone (a user of tenant A without any role).
  notes.byPhone = await note(w.k.kB, 'Ghi chu', (await signedIn(w.ta, PHONE_AUTHOR)).userId);
  await inTenant(sql`UPDATE customer_notes SET deleted_at = now(), updated_at = now()
    WHERE id = ${notes.deleted}::uuid`);
  paged = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${paged}::uuid, ${w.ta}::uuid, 'manual', 'Khach phan trang')`);
    // One transaction: every note has the same now().
    for (let n = 0; n < 35; n += 1) {
      const id = uuidv7();
      pagedNotes.push(id);
      await tx.execute(sql`INSERT INTO customer_notes (id, tenant_id, customer_id, author_user_id,
          body) VALUES (${id}::uuid, ${w.ta}::uuid, ${paged}::uuid, ${w.actors.owner.userId}::uuid,
          ${`Ghi chu ${n}`})`);
    }
  });
  baseline = await counts();
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('GET /customers/:id/timeline access', () => {
  it.each([
    ['owner', 'kB'],
    ['owner', 'kSale'],
    ['mgrB', 'kB'],
    ['mgrB', 'kSale'], // S15-06a: Quản lý holds customer.view at all
    ['saleB', 'kSale'],
    ['ktvB', 'kB'],
    ['doctor', 'kB'],
    ['viewAll', 'kB'],
  ] as const)('%s sees the customer notes of %s', async (key, customer) => {
    const { items } = await page(key, w.k[customer]);
    expect(noteIds(items)).toContain(notes[customer]);
    const mine = items.find((i) => i.id === notes[customer]);
    expect(mine).toMatchObject({ kind: 'customer_note', author: { id: w.actors.owner.userId } });
  });

  it('403 PERMISSION_DENIED without customer.view', async () => {
    expect(codeOf(await get('chatOnly', w.k.kB))).toBe('403 PERMISSION_DENIED');
  });

  it('the same 404 out of scope, for another tenant and for a malformed id', async () => {
    const replies = [
      await get('editB', w.k.kC),
      await get('saleB', w.k.kB),
      await get('owner', w.k.kForeign),
      await get('owner', 'not-a-uuid'),
      await get('ownerT2', w.k.kB),
    ];
    for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const bodies = replies.map((r) => JSON.stringify(problemOf(r.text)));
    expect(new Set(bodies).size).toBe(1);
    for (const reply of replies) {
      expect(reply.text).not.toContain('Khach co so C');
      expect(reply.text).not.toContain('Khach thich tra gung');
    }
  });
});

describe('GET /customers/:id/timeline content', () => {
  it('a merged profile’s notes show on the kept profile; the merged id answers the kept timeline', async () => {
    const kept = await page('owner', w.k.kB);
    expect(noteIds(kept.items)).toContain(notes.kMerged);
    const viaMerged = await page('owner', w.k.kMerged);
    expect(viaMerged.items).toEqual(kept.items);
    expect(viaMerged.nextCursor).toBe(kept.nextCursor);
  });

  it('a deleted note is left out, body and id', async () => {
    const { text, items } = await page('owner', w.k.kB);
    expect(noteIds(items)).not.toContain(notes.deleted);
    expect(text).not.toContain(DELETED);
    expect(text).not.toContain(notes.deleted);
  });

  it.each([
    ['saleB', 'kSale'],
    ['owner', 'kSale'],
    ['owner', 'kB'],
  ] as const)(
    'phones are masked for %s on %s (customer.phone.full or not)',
    async (key, customer) => {
      const { text, items } = await page(key, w.k[customer]);
      for (const form of [...PHONE_FORMS, '0912 345 678', '0987654321'])
        expect(text).not.toContain(form);
      const phoneNote = items.find(
        (i) => i.id === (customer === 'kB' ? notes.phoneB : notes.phoneSale),
      );
      expect(phoneNote).toMatchObject({ body: maskPhonesInText(PHONE_NOTE) });
      if (customer === 'kSale')
        expect(items.find((i) => i.id === notes.rawSale)).toMatchObject({
          body: maskPhonesInText(PHONE_NOTE_RAW),
        });
    },
  );

  it('answers a note of 2001 emoji (4002 UTF-16 units) whole', async () => {
    const { items } = await page('owner', w.k.kB);
    expect(items.find((i) => i.id === notes.wide)).toMatchObject({ body: WIDE });
  });

  it('masks a phone in the author name, for customer.phone.full too', async () => {
    const { text, items } = await page('owner', w.k.kB);
    expect(items.find((i) => i.id === notes.byPhone)).toMatchObject({
      author: { name: maskPhonesInText(PHONE_AUTHOR) },
    });
    expect(text).not.toContain('0912 345 678');
  });

  it('pages 35 notes written at one instant without a gap or a repeat', async () => {
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 10; n += 1) {
      const query = `?kinds=customer_note&limit=10${cursor === null ? '' : `&cursor=${cursor}`}`;
      const { items, nextCursor } = await page('owner', paged, query);
      sizes.push(items.length);
      seen.push(...noteIds(items));
      cursor = nextCursor;
      if (cursor === null) break;
    }
    expect(sizes).toEqual([10, 10, 10, 5]);
    expect(cursor).toBeNull();
    expect(new Set(seen).size).toBe(35);
    expect(seen).toEqual([...pagedNotes].sort().reverse());
  });

  it.each([
    ['a garbage cursor', '?cursor=bm90LWEtY3Vyc29y'],
    ['limit 31', '?limit=31'],
    ['limit 0', '?limit=0'],
    ['an unknown kind', '?kinds=foo'],
    ['a repeated kind', '?kinds=customer_note,customer_note'],
    ['an unknown query key', '?x=1'],
  ])('400 BAD_REQUEST for %s', async (_name, query) => {
    expect(codeOf(await get('owner', w.k.kB, query))).toBe('400 BAD_REQUEST');
  });

  it('kinds filters the item kinds', async () => {
    const other = await page('owner', w.k.kB, '?kinds=internal_note');
    expect(noteIds(other.items)).toEqual([]);
    const only = await page('owner', w.k.kB, '?kinds=customer_note');
    expect(noteIds(only.items)).toContain(notes.kB);
    expect(only.items.every((i) => i.kind === 'customer_note')).toBe(true);
  });

  it('writes nothing: no audit row, no outbox event (after every request above)', async () => {
    await page('owner', w.k.kB);
    expect(await counts()).toEqual(baseline);
  });
});

describe('GET /customers/:id/timeline profile sources (S3-13b)', () => {
  const TAG_NAME = 'VIP 0912345678';
  const STAFF_NAME = 'Le Thi 0987654321';
  const ids = {} as Record<
    'kP' | 'kM' | 'kT' | 'cvP' | 'cvM' | 'tag' | 'staff' | 'consentM' | 'grantP' | 'withdrawP',
    string
  >;
  const tieNotes: string[] = [];
  const tieEvents: string[] = [];
  let snapshot: { audits: number; outbox: number };

  async function call(key: Key, method: string, path: string, status: number, body?: unknown) {
    const reply = await request(w, key, method, path, body);
    expect(reply.status, `${method} ${path}: ${reply.text}`).toBe(status);
    return reply;
  }
  async function newCustomer() {
    const body = { fullName: `Khach ${uuidv7().slice(-6)}` };
    return customerDetailSchema.parse(
      json((await call('owner', 'POST', '/customers', 201, body)).text),
    ).id;
  }
  async function conversation(customerId: string, accountId: string) {
    const id = uuidv7();
    await inTenant(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${w.B}::uuid, ${accountId}::uuid, ${customerId}::uuid,
        'user', ${`thr-${uuidv7()}`}, 'open', now(), now())`);
    return id;
  }
  async function consent(customerId: string, status: 'granted' | 'withdrawn') {
    const id = uuidv7();
    await inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
        text_version, method, recorded_by) VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid,
        ${w.B}::uuid, 'clinical_data', ${status}, 'v1', 'paper', ${ids.staff}::uuid)`);
    return id;
  }
  const versionOf = async (id: string) =>
    (
      await inTenant<{ v: number }>(sql`SELECT version AS v FROM customers WHERE id = ${id}::uuid`)
    )[0]!.v;
  const ofKind = <K extends TimelineItem['kind']>(items: readonly TimelineItem[], kind: K) =>
    items.filter((i): i is Extract<TimelineItem, { kind: K }> => i.kind === kind);

  beforeAll(async () => {
    const accB = (
      await inTenant<{ id: string }>(
        sql`SELECT id::text AS id FROM channel_accounts WHERE branch_id = ${w.B}::uuid`,
      )
    )[0]!.id;
    ids.staff = (await signedIn(w.ta, STAFF_NAME)).userId;
    ids.kP = await newCustomer();
    ids.kM = await newCustomer();
    // A phone claim makes the pair mergeable (S3-11e).
    const value = `091${randomInt(1_000_000, 10_000_000)}`;
    await call('owner', 'POST', `/customers/${ids.kP}/phones`, 201, { phone: value });
    await call('owner', 'POST', `/customers/${ids.kM}/phones`, 409, { phone: value });
    ids.cvP = await conversation(ids.kP, accB);
    ids.cvM = await conversation(ids.kM, accB);
    // On the profile merged later: owner assigns itself, tier new -> vip, a consent.
    const self = { userId: w.actors.owner.userId, kind: 'sale' };
    await call('owner', 'POST', `/conversations/${ids.cvM}/assignees`, 201, self);
    await call('owner', 'PATCH', `/customers/${ids.kM}`, 200, { version: 1, tier: 'vip' });
    ids.consentM = await consent(ids.kM, 'granted');
    // On the kept profile: mgrB assigns then removes saleB.
    const sale = { userId: w.actors.saleB.userId, kind: 'sale' };
    await call('mgrB', 'POST', `/conversations/${ids.cvP}/assignees`, 201, sale);
    await call('mgrB', 'DELETE', `/conversations/${ids.cvP}/assignees/${sale.userId}`, 204);
    await call('owner', 'POST', `/customers/${ids.kP}/merge`, 200, {
      mergedCustomerId: ids.kM,
      keptVersion: await versionOf(ids.kP),
      mergedVersion: await versionOf(ids.kM),
    });
    // Tier and stage in one PATCH (one item, two changes); a name only edit (no item).
    const both = { version: await versionOf(ids.kP), tier: 'loyal', stage: 'booked' };
    await call('owner', 'PATCH', `/customers/${ids.kP}`, 200, both);
    const named = { version: await versionOf(ids.kP), fullName: 'Ten moi' };
    await call('owner', 'PATCH', `/customers/${ids.kP}`, 200, named);
    const tag = await call('owner', 'POST', '/customer-tags', 201, {
      name: TAG_NAME,
      color: 'rose',
    });
    ids.tag = (json(tag.text) as { id: string }).id;
    await call('owner', 'PUT', `/customers/${ids.kP}/tags/${ids.tag}`, 204);
    await call('owner', 'DELETE', `/customers/${ids.kP}/tags/${ids.tag}`, 204);
    ids.grantP = await consent(ids.kP, 'granted');
    ids.withdrawP = await consent(ids.kP, 'withdrawn');
    // S13-03a: the customer's own app consent (no staff recorder) is not a clinical_data consent
    // and never reaches the consent timeline.
    await inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
        text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid, ${ids.kP}::uuid,
        ${w.B}::uuid, 'portal_clinical_view', 'granted', 'v1', 'customer_app', NULL)`);
    // saleB's customer: a phone-named tag and a consent by the phone-named staff.
    await call('owner', 'PUT', `/customers/${w.k.kSale}/tags/${ids.tag}`, 204);
    await consent(w.k.kSale, 'granted');
    // Other audited actions of the customer: never an item.
    await call('owner', 'POST', `/customers/${ids.kP}/phone/reveal`, 200, {});
    await withTenant(w.ta, (tx) =>
      new AuditWriter().record(tx, {
        action: 'customer.clinical_viewed',
        actor: { kind: 'user', id: w.actors.owner.userId },
        objectId: ids.kP,
        after: { sections: ['notes'] },
      }),
    );
    // Two kinds at one instant: one transaction, one now().
    ids.kT = uuidv7();
    await withTenant(w.ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${ids.kT}::uuid, ${w.ta}::uuid, 'manual', 'Khach trung gio')`);
      for (let n = 0; n < 2; n += 1) {
        const note = uuidv7();
        const event = uuidv7();
        tieNotes.push(note);
        tieEvents.push(event);
        await tx.execute(sql`INSERT INTO customer_notes (id, tenant_id, customer_id, author_user_id,
            body) VALUES (${note}::uuid, ${w.ta}::uuid, ${ids.kT}::uuid,
            ${w.actors.owner.userId}::uuid, ${`Trung gio ${n}`})`);
        await tx.execute(sql`INSERT INTO customer_assignee_events (id, tenant_id, customer_id,
            user_id, kind, action, source, actor_user_id) VALUES (${event}::uuid, ${w.ta}::uuid,
            ${ids.kT}::uuid, ${w.actors.owner.userId}::uuid, 'sale', 'assigned', 'system',
            ${w.actors.owner.userId}::uuid)`);
      }
    });
    snapshot = await counts();
  }, 60_000);

  it('assignee items: assigned and removed by a manager, a self assignment without actor', async () => {
    const { items } = await page('owner', ids.kP);
    const assignees = ofKind(items, 'assignee');
    const sale = { id: w.actors.saleB.userId, name: 'Staff saleB' };
    const mgr = { id: w.actors.mgrB.userId, name: 'Staff mgrB' };
    const common = { assigneeKind: 'sale', source: 'manager' };
    expect(assignees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...common, user: sale, action: 'unassigned', actor: mgr }),
        expect.objectContaining({ ...common, user: sale, action: 'assigned', actor: mgr }),
        expect.objectContaining({
          ...common,
          user: { id: w.actors.owner.userId, name: 'Staff owner' },
          action: 'assigned',
          actor: null,
        }),
      ]),
    );
    const removed = assignees.findIndex((i) => i.action === 'unassigned');
    const added = assignees.findIndex((i) => i.action === 'assigned' && i.user.id === sale.id);
    expect(removed).toBeLessThan(added); // newest first
    for (const item of assignees)
      expect(Object.keys(item).sort()).toEqual(
        ['action', 'actor', 'assigneeKind', 'at', 'id', 'kind', 'source', 'user'].sort(),
      );
  });

  it('profile_change items: tier of the merged profile, tier and stage in one item, tag added then removed', async () => {
    const { items } = await page('owner', ids.kP);
    const owner = { id: w.actors.owner.userId, name: 'Staff owner' };
    const tag = { id: ids.tag, name: maskPhonesInText(TAG_NAME) };
    expect(
      ofKind(items, 'profile_change').map(({ actor, changes }) => ({ actor, changes })),
    ).toEqual([
      { actor: owner, changes: [{ field: 'tag', action: 'removed', tag }] },
      { actor: owner, changes: [{ field: 'tag', action: 'added', tag }] },
      {
        actor: owner,
        changes: [
          { field: 'tier', from: 'new', to: 'loyal' },
          { field: 'stage', from: 'consulting', to: 'booked' },
        ],
      },
      { actor: owner, changes: [{ field: 'tier', from: 'new', to: 'vip' }] },
    ]);
  });

  it('a name edit, a phone change, a full phone view and a clinical view make no item', async () => {
    const audited = await inTenant<{ action: string }>(sql`SELECT action FROM audit_logs
      WHERE object_type = 'customer' AND object_id = ${ids.kP}::uuid`);
    expect(audited.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'customer.updated',
        'customer.identity_changed',
        'customer.phone_viewed',
        'customer.clinical_viewed',
      ]),
    );
    const { items } = await page('owner', ids.kP, '?kinds=profile_change');
    expect(items).toHaveLength(4); // the four of the case above, nothing else
  });

  it('a merge item names the actor only', async () => {
    const { items } = await page('owner', ids.kP);
    const merges = ofKind(items, 'merge');
    expect(merges).toHaveLength(1);
    expect(merges[0]).toEqual({
      kind: 'merge',
      id: expect.any(String),
      at: expect.any(String),
      actor: { id: w.actors.owner.userId, name: 'Staff owner' },
    });
  });

  it('consent items newest first, the merged profile’s included, staff name masked', async () => {
    const { items } = await page('owner', ids.kP);
    const recordedBy = { id: ids.staff, name: maskPhonesInText(STAFF_NAME) };
    const fixed = {
      consentKind: 'clinical_data',
      textVersion: 'v1',
      method: 'paper',
      recordedBy,
      branch: { id: w.B, name: 'Branch B' },
    };
    expect(ofKind(items, 'consent')).toEqual([
      { kind: 'consent', id: ids.withdrawP, at: expect.any(String), status: 'withdrawn', ...fixed },
      { kind: 'consent', id: ids.grantP, at: expect.any(String), status: 'granted', ...fixed },
      { kind: 'consent', id: ids.consentM, at: expect.any(String), status: 'granted', ...fixed },
    ]);
  });

  it('the merged id answers the kept timeline', async () => {
    const kept = await page('owner', ids.kP);
    const viaMerged = await page('owner', ids.kM);
    expect(viaMerged.items).toEqual(kept.items);
  });

  it('403 without customer.view, the same 404 out of scope, no item text', async () => {
    const denied = await get('chatOnly', ids.kP);
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    const missed = await get('saleB', ids.kP);
    expect(codeOf(missed)).toBe('404 NOT_FOUND');
    expect(codeOf(await get('saleB', w.k.kB))).toBe('404 NOT_FOUND');
    for (const reply of [denied, missed]) {
      expect(reply.text).not.toContain(ids.withdrawP);
      expect(reply.text).not.toContain('Staff mgrB');
    }
  });

  it('two kinds at one instant page one by one: notes then assignee events, ids descending', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 6; n += 1) {
      const query = `?limit=1${cursor === null ? '' : `&cursor=${cursor}`}`;
      const { items, nextCursor } = await page('owner', ids.kT, query);
      seen.push(...items.map((i) => `${i.kind}:${i.id}`));
      cursor = nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual([
      ...[...tieNotes]
        .sort()
        .reverse()
        .map((id) => `customer_note:${id}`),
      ...[...tieEvents]
        .sort()
        .reverse()
        .map((id) => `assignee:${id}`),
    ]);
  });

  it.each([
    ['owner', 'kP'],
    ['owner', 'kSale'],
    ['saleB', 'kSale'],
  ] as const)('%s on %s: tag and staff names masked', async (key, customer) => {
    const id = customer === 'kP' ? ids.kP : w.k.kSale;
    const { text, items } = await page(key, id);
    for (const form of [...PHONE_FORMS, '0912345678', '0987654321'])
      expect(text).not.toContain(form);
    expect(ofKind(items, 'consent').length).toBeGreaterThan(0);
    for (const item of ofKind(items, 'consent'))
      expect(item.recordedBy.name).toBe(maskPhonesInText(STAFF_NAME));
    expect(ofKind(items, 'profile_change').length).toBeGreaterThan(0);
  });

  it('kinds=assignee,merge answers those two kinds only', async () => {
    const { items } = await page('owner', ids.kP, '?kinds=assignee,merge');
    expect(new Set(items.map((i) => i.kind))).toEqual(new Set(['assignee', 'merge']));
  });

  it('writes nothing: no audit row, no outbox event', async () => {
    await page('owner', ids.kP);
    await page('saleB', w.k.kSale);
    expect(await counts()).toEqual(snapshot);
  });
});

describe('GET /customers/:id/timeline chat sources (S3-13c)', () => {
  const PHONE_MSG = 'sdt em 0912345678';
  const PHONE_INTERNAL = `Ghi chu noi bo: goi ${PHONE_SALE}`;
  const RECALLED = `Tin da thu hoi ${uuidv7()}`;
  const ECHO = `Echo trung ${uuidv7()}`;
  const GONE = `Ghi chu noi bo da xoa ${uuidv7()}`;
  // Fixed instants of next month (its partition exists: migrations keep the next three months).
  const today = new Date();
  const [Y, M] = [today.getUTCFullYear(), today.getUTCMonth() + 1];
  /** `hh:mm` in Vietnam (UTC+7) on day 5 + `offset` of next month, as a UTC ISO instant. */
  const vn = (offset: number, hh: number, mm = 0) =>
    new Date(Date.UTC(Y, M, 5 + offset, hh - 7, mm)).toISOString();
  const vnDay = (offset: number) => new Date(Date.UTC(Y, M, 5 + offset)).toISOString().slice(0, 10);
  // The phone starts at code point 193: a cut at 200 before masking leaves `09123456` bare.
  const BOUNDARY = `${'a'.repeat(192)}0912345678 nhe`;
  const ids = {} as Record<
    'accB' | 'kD' | 'cvD' | 'kT' | 'cvT' | 'kE' | 'cvE' | 'noteB' | 'noteC' | 'gone',
    string
  >;
  const tie = {} as Record<'internal' | 'customer' | 'assignee', string>;
  let snapshot: { audits: number; outbox: number };
  /** customer.view and chat.queue (all), no chat.view: a role made here, not in the fixture. */
  let queueOnly: SignedIn;
  const asQueueOnly = (path: string) =>
    send(w.server.port, 'GET', `${w.host}:${w.server.port}`, path, {
      lines: [['authorization', `Bearer ${queueOnly.token}`]],
    });

  type Fields = { text?: string | null; kind?: string; recalled?: boolean; into?: string[] };
  /** A message as spa_app; `into`: [id, sent_at] of the message it is merged into (an echo). */
  const message = (conversationId: string, sentAt: string, f: Fields = {}) => sql`INSERT INTO
      messages (id, tenant_id, sent_at, conversation_id, channel_account_id, direction, origin,
        msg_type, content_kind, text, zalo_msg_id, received_at, recalled_at, merged_into_id,
        merged_into_sent_at)
    SELECT ${uuidv7()}::uuid, c.tenant_id, ${sentAt}::timestamptz, c.id, c.channel_account_id,
      ${f.into ? 'outbound' : 'inbound'}, ${f.into ? 'other_device' : 'customer'}, 'webchat',
      ${f.kind ?? 'text'}, ${f.text === undefined ? 'tin nhan' : f.text}, ${`z-${uuidv7()}`},
      ${sentAt}::timestamptz, ${f.recalled ? sentAt : null}::timestamptz,
      ${f.into?.[0] ?? null}::uuid, ${f.into?.[1] ?? null}::timestamptz
    FROM conversations c WHERE c.id = ${conversationId}::uuid`;
  const customerIn = (id: string, name: string) => sql`INSERT INTO customers (id, tenant_id,
      source, full_name) VALUES (${id}::uuid, ${w.ta}::uuid, 'manual', ${name})`;
  const conversationOf = (id: string, customerId: string) => sql`INSERT INTO conversations (id,
      tenant_id, branch_id, channel_account_id, customer_id, thread_type, thread_id, status,
      status_at, last_message_at) VALUES (${id}::uuid, ${w.ta}::uuid, ${w.B}::uuid,
      ${ids.accB}::uuid, ${customerId}::uuid, 'user', ${`thr-${uuidv7()}`}, 'open', now(), now())`;
  async function internalNote(key: Key, conversationId: string, body: string) {
    const reply = await request(w, key, 'POST', `/conversations/${conversationId}/notes`, { body });
    expect(reply.status, reply.text).toBe(201);
    return (json(reply.text) as { id: string }).id;
  }
  const ofKind = <K extends TimelineItem['kind']>(items: readonly TimelineItem[], kind: K) =>
    items.filter((i): i is Extract<TimelineItem, { kind: K }> => i.kind === kind);
  /** Every page (limit 30), newest first; the texts for the leak checks. */
  async function everything(key: Key, id: string) {
    const items: TimelineItem[] = [];
    const texts: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 20; n += 1) {
      const got = await page(key, id, cursor === null ? '' : `?cursor=${cursor}`);
      items.push(...got.items);
      texts.push(got.text);
      cursor = got.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    return { items, text: texts.join('\n') };
  }
  type ChatKind = 'conversation_day' | 'internal_note';
  const conversationsOf = (items: readonly TimelineItem[], kind: ChatKind) =>
    [...new Set(ofKind(items, kind).map((i) => i.conversationId))].sort();

  beforeAll(async () => {
    ids.accB = (
      await inTenant<{ id: string }>(
        sql`SELECT id::text AS id FROM channel_accounts WHERE branch_id = ${w.B}::uuid`,
      )
    )[0]!.id;
    const { cvB, cvC } = w.cv;
    const first = uuidv7();
    await withTenant(w.ta, async (tx) => {
      // cvB, day D: three messages (the last at 23:30 Vietnam = 16:30 UTC) and a later echo
      // merged into the first (neither counted nor shown).
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
          received_at)
        SELECT ${first}::uuid, c.tenant_id, ${vn(0, 9)}::timestamptz, c.id, c.channel_account_id,
          'inbound', 'customer', 'webchat', 'text', 'chao spa', ${`z-${uuidv7()}`}, now()
        FROM conversations c WHERE c.id = ${cvB}::uuid`);
      await tx.execute(message(cvB, vn(0, 12), { text: 'hoi gia' }));
      await tx.execute(message(cvB, vn(0, 23, 30), { text: 'tin cuoi ngay D' }));
      await tx.execute(message(cvB, vn(0, 23, 45), { text: ECHO, into: [first, vn(0, 9)] }));
      // cvB, day D+1: 00:10 Vietnam (17:10 UTC of day D), then a recalled last message.
      await tx.execute(message(cvB, vn(1, 0, 10), { text: 'dem khuya' }));
      await tx.execute(message(cvB, vn(1, 8), { text: RECALLED, recalled: true }));
      // cvB, day D+2: a phone in the last message.
      await tx.execute(message(cvB, vn(2, 9), { text: PHONE_MSG }));
      // cvC (branch C), day D: a text then a photo last.
      await tx.execute(message(cvC, vn(0, 10), { text: 'tin co so C' }));
      await tx.execute(message(cvC, vn(0, 11), { text: null, kind: 'photo' }));
    });
    ids.noteB = await internalNote('owner', cvB, PHONE_INTERNAL);
    ids.noteC = await internalNote('owner', cvC, 'Ghi chu noi bo co so C');
    ids.gone = await internalNote('owner', cvB, GONE);
    const removed = await request(w, 'owner', 'DELETE', `/conversations/${cvB}/notes/${ids.gone}`);
    expect(removed.status, removed.text).toBe(204);
    // Paging: 35 days of messages on a fresh customer's conversation (branch B).
    [ids.kD, ids.cvD] = [uuidv7(), uuidv7()];
    await withTenant(w.ta, async (tx) => {
      await tx.execute(customerIn(ids.kD, 'Khach 35 ngay'));
      await tx.execute(conversationOf(ids.cvD, ids.kD));
      for (let n = 0; n < 35; n += 1) await tx.execute(message(ids.cvD, vn(n, 10)));
    });
    // Four kinds at one instant: one transaction, one now().
    [ids.kT, ids.cvT] = [uuidv7(), uuidv7()];
    [tie.internal, tie.customer, tie.assignee] = [uuidv7(), uuidv7(), uuidv7()];
    await withTenant(w.ta, async (tx) => {
      await tx.execute(customerIn(ids.kT, 'Khach trung gio chat'));
      await tx.execute(conversationOf(ids.cvT, ids.kT));
      await tx.execute(sql`INSERT INTO internal_notes (id, tenant_id, conversation_id, branch_id,
          author_user_id, body) VALUES (${tie.internal}::uuid, ${w.ta}::uuid, ${ids.cvT}::uuid,
          ${w.B}::uuid, ${w.actors.owner.userId}::uuid, 'Trung gio noi bo')`);
      await tx.execute(sql`INSERT INTO customer_notes (id, tenant_id, customer_id, author_user_id,
          body) VALUES (${tie.customer}::uuid, ${w.ta}::uuid, ${ids.kT}::uuid,
          ${w.actors.owner.userId}::uuid, 'Trung gio khach')`);
      await tx.execute(sql`INSERT INTO customer_assignee_events (id, tenant_id, customer_id,
          user_id, kind, action, source, actor_user_id) VALUES (${tie.assignee}::uuid,
          ${w.ta}::uuid, ${ids.kT}::uuid, ${w.actors.owner.userId}::uuid, 'sale', 'assigned',
          'system', ${w.actors.owner.userId}::uuid)`);
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
          received_at)
        SELECT ${uuidv7()}::uuid, c.tenant_id, now(), c.id, c.channel_account_id, 'inbound',
          'customer', 'webchat', 'text', 'trung gio', ${`z-${uuidv7()}`}, now()
        FROM conversations c WHERE c.id = ${ids.cvT}::uuid`);
    });
    // A phone across the 200th code point of a day preview (a fresh customer, branch B).
    [ids.kE, ids.cvE] = [uuidv7(), uuidv7()];
    await withTenant(w.ta, async (tx) => {
      await tx.execute(customerIn(ids.kE, 'Khach sdt o ranh gioi'));
      await tx.execute(conversationOf(ids.cvE, ids.kE));
      await tx.execute(message(ids.cvE, vn(3, 10), { text: BOUNDARY }));
    });
    // kB's conversations have no Sale assignee: both are in this actor's queue.
    queueOnly = await signedIn(w.ta, 'Staff queueOnly');
    const roleId = uuidv7();
    await withTenant(w.ta, async (tx) => {
      await tx.insert(roles).values({ id: roleId, tenantId: w.ta, name: `Queue only ${roleId}` });
      await tx.insert(rolePermissions).values(
        (['customer.view', 'chat.queue'] as const).map((permissionKey) => ({
          tenantId: w.ta,
          roleId,
          permissionKey,
          scope: 'all' as const,
        })),
      );
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: w.ta, userId: queueOnly.userId, roleId, branchId: null });
    });
    snapshot = await counts();
  }, 60_000);

  it('groups messages per conversation and Vietnam day: count, first, last, preview', async () => {
    const { items, text } = await everything('owner', w.k.kB);
    const days = ofKind(items, 'conversation_day').filter((i) => i.conversationId === w.cv.cvB);
    const group = (d: number, count: number, from: string, to: string, preview: string | null) => ({
      kind: 'conversation_day',
      id: `${w.cv.cvB}:${vnDay(d)}`,
      at: to,
      conversationId: w.cv.cvB,
      day: vnDay(d),
      branch: { id: w.B, name: 'Branch B' },
      messageCount: count,
      firstAt: from,
      lastAt: to,
      preview,
    });
    expect(days).toEqual([
      group(2, 1, vn(2, 9), vn(2, 9), maskPhonesInText(PHONE_MSG)),
      group(1, 2, vn(1, 0, 10), vn(1, 8), null), // recalled last message
      group(0, 3, vn(0, 9), vn(0, 23, 30), 'tin cuoi ngay D'), // the echo neither counted nor last
    ]);
    // 00:10 Vietnam of D+1 is still day D in UTC.
    expect(vn(1, 0, 10).slice(0, 10)).toBe(vnDay(0));
    const photoDay = ofKind(items, 'conversation_day').find((i) => i.conversationId === w.cv.cvC);
    expect(photoDay).toMatchObject({
      day: vnDay(0),
      messageCount: 2,
      preview: null, // a photo last
      branch: { id: w.C, name: 'Branch C' },
    });
    expect(text).not.toContain(RECALLED);
    expect(text).not.toContain(ECHO);
  });

  it.each<[Key, ('cvB' | 'cvC')[]]>([
    ['owner', ['cvB', 'cvC']],
    ['doctor', ['cvB', 'cvC']],
    ['ktvB', ['cvB', 'cvC']], // chat.view assigned: the technician of kB
    ['mgrB', ['cvB']], // chat.view and chat.queue of branch B only
    ['viewAll', []], // no chat permission: no chat item, customer notes still
  ])('%s sees the chat items of %j only', async (key, visible) => {
    const { items } = await everything(key, w.k.kB);
    const expected = visible.map((c) => w.cv[c]).sort();
    expect(conversationsOf(items, 'conversation_day')).toEqual(expected);
    expect(conversationsOf(items, 'internal_note')).toEqual(expected);
    expect(noteIds(items)).toContain(notes.kB);
    if (!visible.includes('cvC')) {
      expect(JSON.stringify(items)).not.toContain(w.cv.cvC);
      expect(JSON.stringify(items)).not.toContain('tin co so C');
    }
  });

  it('customer.view and chat.queue without chat.view: no conversation day, no internal note', async () => {
    // The inbox refuses this actor the notes of a conversation of its queue.
    const notesReply = await asQueueOnly(`/conversations/${w.cv.cvB}/notes`);
    expect(codeOf(notesReply)).toBe('403 PERMISSION_DENIED');
    const items: TimelineItem[] = [];
    const texts: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 20; n += 1) {
      const reply = await asQueueOnly(
        `/customers/${w.k.kB}/timeline${cursor === null ? '' : `?cursor=${cursor}`}`,
      );
      expect(reply.status, reply.text).toBe(200);
      const got = customerTimelinePageSchema.parse(json(reply.text));
      items.push(...got.items);
      texts.push(reply.text);
      cursor = got.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(noteIds(items)).toContain(notes.kB); // customer.view still answers
    expect(items.filter((i) => i.kind === 'conversation_day')).toEqual([]);
    expect(items.filter((i) => i.kind === 'internal_note')).toEqual([]);
    const text = texts.join('\n');
    for (const leak of [w.cv.cvB, w.cv.cvC, ids.noteB, ids.noteC, 'tin cuoi ngay D'])
      expect(text).not.toContain(leak);
  });

  it('a phone across the 200th code point of a preview is masked, then cut', async () => {
    const { items, text } = await page('owner', ids.kE, '?kinds=conversation_day');
    const [day] = ofKind(items, 'conversation_day');
    expect(day?.preview).toBe([...maskPhonesInText(BOUNDARY)].slice(0, 200).join(''));
    expect(day?.preview).not.toMatch(/[0-9]{4}/);
    expect(text).not.toContain('09123456');
  });

  it('403 without customer.view, chat permissions or not', async () => {
    expect(codeOf(await get('chatOnly', w.k.kB))).toBe('403 PERMISSION_DENIED');
  });

  it('internal notes: author and body, a deleted one left out', async () => {
    const { items, text } = await everything('owner', w.k.kB);
    const internal = ofKind(items, 'internal_note');
    expect(internal.find((i) => i.id === ids.noteB)).toEqual({
      kind: 'internal_note',
      id: ids.noteB,
      at: expect.any(String),
      conversationId: w.cv.cvB,
      author: { id: w.actors.owner.userId, name: 'Staff owner' },
      body: maskPhonesInText(PHONE_INTERNAL),
    });
    expect(internal.map((i) => i.id)).toContain(ids.noteC);
    expect(internal.map((i) => i.id)).not.toContain(ids.gone);
    expect(text).not.toContain(GONE);
    expect(text).not.toContain(ids.gone);
  });

  it.each(['owner', 'mgrB'] as const)('%s: phones masked in previews and notes', async (key) => {
    const { items, text } = await everything(key, w.k.kB);
    for (const form of PHONE_FORMS) expect(text).not.toContain(form);
    expect(ofKind(items, 'conversation_day').map((i) => i.preview)).toContain(
      maskPhonesInText(PHONE_MSG),
    );
    expect(ofKind(items, 'internal_note').map((i) => i.body)).toContain(
      maskPhonesInText(PHONE_INTERNAL),
    );
  });

  it('four kinds at one instant page one by one in byte order of the kind', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 8; n += 1) {
      const { items, nextCursor } = await page(
        'owner',
        ids.kT,
        `?limit=1${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      seen.push(...items.map((i) => `${i.kind}:${i.id}`));
      cursor = nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual([
      `internal_note:${tie.internal}`,
      `customer_note:${tie.customer}`,
      `conversation_day:${ids.cvT}:${seen[2]?.slice(-10)}`,
      `assignee:${tie.assignee}`,
    ]);
    expect(seen[2]).toMatch(/^conversation_day:[0-9a-f-]{36}:\d{4}-\d{2}-\d{2}$/);
  });

  it('pages 35 day groups without a gap or a repeat, while the newest one grows', async () => {
    const query = (cursor: string | null) =>
      `?kinds=conversation_day&limit=10${cursor === null ? '' : `&cursor=${cursor}`}`;
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 10; n += 1) {
      const { items, nextCursor } = await page('owner', ids.kD, query(cursor));
      sizes.push(items.length);
      seen.push(...items.map((i) => i.id));
      if (n === 0) {
        expect(items[0]).toMatchObject({ day: vnDay(34), messageCount: 1 });
        // A later message of the newest day, after the first page.
        await inTenant(message(ids.cvD, vn(34, 11)));
      }
      cursor = nextCursor;
      if (cursor === null) break;
    }
    expect(sizes).toEqual([10, 10, 10, 5]);
    expect(seen).toEqual(Array.from({ length: 35 }, (_, n) => `${ids.cvD}:${vnDay(34 - n)}`));
    const { items } = await page('owner', ids.kD, query(null));
    expect(items[0]).toMatchObject({ day: vnDay(34), messageCount: 2, lastAt: vn(34, 11) });
  });

  it('kinds=conversation_day answers day groups only', async () => {
    const { items } = await page('owner', w.k.kB, '?kinds=conversation_day');
    expect(items.length).toBe(4);
    expect(items.every((i) => i.kind === 'conversation_day')).toBe(true);
  });

  it('writes nothing: no audit row, no outbox event', async () => {
    await page('owner', w.k.kB);
    await page('mgrB', w.k.kB);
    expect(await counts()).toEqual(snapshot);
  });
});

describe('GET /customers/:id/timeline clinical source (S3-13d)', () => {
  const MARK = 'CLINICAL-SECRET';
  const ids = {} as Record<'noteB' | 'photoB' | 'profileB' | 'profileSale' | 'noteMerged', string>;
  let author: SignedIn;
  let custom: SignedIn;
  let envelope: Buffer;
  let photoKey: string;
  let snapshot: { audits: number; outbox: number; viewed: number };
  const snap = async () => {
    const [row] = await inTenant<{ viewed: number }>(sql`SELECT count(*)::int AS viewed
      FROM audit_logs WHERE action = 'customer.clinical_viewed'`);
    return { ...(await counts()), viewed: row!.viewed };
  };
  /** customer.view all + customer.clinical.view of branch C only: a role made here. */
  const asCustom = (path: string) =>
    send(w.server.port, 'GET', `${w.host}:${w.server.port}`, path, {
      lines: [['authorization', `Bearer ${custom.token}`]],
    });
  /** Every page of one timeline (at most 20 pages). */
  async function everything(fetch: (query: string) => ReturnType<typeof get>) {
    const items: TimelineItem[] = [];
    const texts: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 20; n += 1) {
      const reply = await fetch(cursor === null ? '' : `?cursor=${cursor}`);
      expect(reply.status, reply.text).toBe(200);
      const got = customerTimelinePageSchema.parse(json(reply.text));
      items.push(...got.items);
      texts.push(reply.text);
      cursor = got.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    return { items, text: texts.join('\n') };
  }
  const by = (key: Key, id: string) => (query: string) => get(key, id, query);
  type ClinicalItem = Extract<TimelineItem, { kind: 'clinical' }>;
  const clinicalOf = (items: readonly TimelineItem[]) =>
    items.filter((i): i is ClinicalItem => i.kind === 'clinical');
  const clinicalNote = (id: string, customerId: string, kind: 'doctor_note' | 'session_note') =>
    sql`INSERT INTO customer_clinical_notes
      (id, tenant_id, customer_id, branch_id, kind, body_enc, key_version, author_user_id)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.B}::uuid, ${kind},
        ${envelope}, 1, ${author.userId}::uuid)`;
  const clinicalProfile = (id: string, customerId: string) =>
    sql`INSERT INTO customer_clinical_profiles (id, tenant_id, customer_id, skin_condition_enc,
        allergies_enc, contraindications_enc, key_version, updated_by)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${envelope}, ${envelope}, NULL, 1,
        ${author.userId}::uuid)`;

  /** S3-12a (migration 0051): a clinical row needs a granted consent first (by the owner, so no
   * author name or id reaches a consent item). */
  const grant = (customerId: string, status: 'granted' | 'withdrawn' = 'granted') =>
    inTenant(sql`INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status,
        text_version, method, recorded_by) VALUES (${uuidv7()}::uuid, ${w.ta}::uuid,
        ${customerId}::uuid, ${w.B}::uuid, 'clinical_data', ${status}, 'v1', 'staff_attested',
        ${w.actors.owner.userId}::uuid)`);

  beforeAll(async () => {
    // 64 bytes: the marker, then random bytes (a fake ciphertext, never decrypted).
    envelope = Buffer.concat([Buffer.from(MARK), randomBytes(64 - MARK.length)]);
    author = await signedIn(w.ta, `Tac gia da lieu ${uuidv7()}`);
    photoKey = `tenants/${w.ta}/clinical/${w.k.kB}/x.jpg`;
    for (const key of ['noteB', 'photoB', 'profileB', 'profileSale', 'noteMerged'] as const)
      ids[key] = uuidv7();
    await grant(w.k.kB);
    await grant(w.k.kSale);
    await inTenant(clinicalNote(ids.noteB, w.k.kB, 'doctor_note'));
    // The database refuses clinical rows for an already merged customer (S3-12a), so the merged
    // profile's note is written first and that profile (branch B) is then merged into kB.
    const mergedLater = uuidv7();
    await inTenant(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${mergedLater}::uuid, ${w.ta}::uuid, 'manual', 'Gop sau')`);
    await grant(mergedLater);
    await inTenant(clinicalNote(ids.noteMerged, mergedLater, 'session_note'));
    await inTenant(sql`UPDATE customers SET merged_into_id = ${w.k.kB}::uuid, merged_at = now()
      WHERE id = ${mergedLater}::uuid`);
    await inTenant(clinicalProfile(ids.profileB, w.k.kB));
    await inTenant(clinicalProfile(ids.profileSale, w.k.kSale));
    await inTenant(sql`INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind,
        storage_key, mime_type, size_bytes, taken_on, uploaded_by)
      VALUES (${ids.photoB}::uuid, ${w.ta}::uuid, ${w.k.kB}::uuid, 'before', ${photoKey},
        'image/jpeg', 1024, NULL, ${author.userId}::uuid)`);
    custom = await signedIn(w.ta, 'Staff clinical C');
    const [viewRole, clinicalRole] = [uuidv7(), uuidv7()];
    await withTenant(w.ta, async (tx) => {
      for (const [roleId, permissionKey, scope] of [
        [viewRole, 'customer.view', 'all'],
        [clinicalRole, 'customer.clinical.view', 'branch'],
      ] as const) {
        await tx.insert(roles).values({ id: roleId, tenantId: w.ta, name: `Clinical ${roleId}` });
        await tx.insert(rolePermissions).values({ tenantId: w.ta, roleId, permissionKey, scope });
      }
      await tx.insert(userBranchRoles).values([
        { tenantId: w.ta, userId: custom.userId, roleId: viewRole, branchId: null },
        { tenantId: w.ta, userId: custom.userId, roleId: clinicalRole, branchId: w.C },
      ]);
    });
    snapshot = await snap();
  }, 60_000);

  it.each(['owner', 'mgrB', 'doctor', 'ktvB'] as const)(
    '%s (customer.clinical.view covering kB) sees title-only clinical items of kB',
    async (key) => {
      const { items } = await everything(by(key, w.k.kB));
      const clinical = clinicalOf(items);
      expect(clinical.map((i) => i.id).sort()).toEqual(
        [ids.noteB, ids.photoB, ids.profileB, ids.noteMerged].sort(),
      );
      for (const item of clinical) {
        expect(Object.keys(item).sort()).toEqual(['at', 'id', 'kind', 'title']);
        expect(item.title).toBe('clinical_record_updated');
      }
    },
  );

  it('a merged profile’s clinical row shows (title only) on the kept timeline', async () => {
    const { items } = await page('owner', w.k.kB, '?kinds=clinical');
    expect(items.find((i) => i.id === ids.noteMerged)).toEqual({
      kind: 'clinical',
      id: ids.noteMerged,
      at: expect.any(String),
      title: 'clinical_record_updated',
    });
  });

  it('saleB (no customer.clinical.*) sees no clinical item, other items still', async () => {
    const { items, text } = await everything(by('saleB', w.k.kSale));
    expect(clinicalOf(items)).toEqual([]);
    expect(noteIds(items)).toContain(notes.kSale);
    expect(text).not.toContain(ids.profileSale);
    const only = await page('saleB', w.k.kSale, '?kinds=clinical');
    expect(only.items).toEqual([]);
    expect(only.nextCursor).toBeNull();
  });

  it('viewAll (customer.view only) sees no clinical item of kB', async () => {
    const { items } = await everything(by('viewAll', w.k.kB));
    expect(clinicalOf(items)).toEqual([]);
    expect(noteIds(items)).toContain(notes.kB);
  });

  it('customer.view all with customer.clinical.view of branch C sees no clinical item of kSale (primary C, no C membership)', async () => {
    // S15-06b (ADR 0003 M6): kSale has no appointment and no 1-1 thread, so it belongs to no
    // branch whatever its primary branch.
    const { items, text } = await everything((query) =>
      asCustom(`/customers/${w.k.kSale}/timeline${query}`),
    );
    expect(clinicalOf(items)).toEqual([]);
    expect(noteIds(items)).toContain(notes.kSale);
    for (const id of Object.values(ids)) expect(text).not.toContain(id);
  });

  it('customer.clinical.view of branch C reaches kB (primary B) through its 1-1 thread on C’s account (M6)', async () => {
    const { items } = await everything((query) =>
      asCustom(`/customers/${w.k.kB}/timeline${query}`),
    );
    expect(
      clinicalOf(items)
        .map((i) => i.id)
        .sort(),
    ).toEqual([ids.noteB, ids.photoB, ids.profileB, ids.noteMerged].sort());
  });

  it('no consent needed: consent recorded then withdrawn, owner sees the title', async () => {
    const id = uuidv7();
    // S3-12a: the row needs an effective consent when written. kC itself keeps no consent row:
    // the grant is on kMerged2 (merged into kC, so on kC's lineage) and is withdrawn afterwards.
    await grant(w.k.kMerged2);
    await inTenant(clinicalProfile(id, w.k.kC));
    await grant(w.k.kMerged2, 'withdrawn');
    const [row] = await inTenant<{ n: number }>(sql`SELECT count(*)::int AS n FROM consents
      WHERE customer_id = ${w.k.kC}::uuid`);
    expect(row!.n).toBe(0);
    const [latest] = await inTenant<{ status: string }>(sql`SELECT status FROM consents
      WHERE customer_id IN (${w.k.kC}::uuid, ${w.k.kMerged2}::uuid) AND kind = 'clinical_data'
      ORDER BY created_at DESC, id DESC LIMIT 1`);
    expect(latest!.status).toBe('withdrawn');
    const { items } = await page('owner', w.k.kC, '?kinds=clinical');
    expect(items.map((i) => i.id)).toEqual([id]);
  });

  it.each(['owner', 'doctor', 'ktvB'] as const)('%s: no clinical content', async (key) => {
    const { text } = await everything(by(key, w.k.kB));
    for (const leak of [
      photoKey,
      'tenants/',
      'storage',
      'CLINICAL',
      envelope.toString('hex'),
      envelope.toString('base64'),
      envelope.subarray(MARK.length).toString('hex'),
      envelope.subarray(MARK.length).toString('base64'),
      'doctor_note',
      'session_note',
      author.userId,
      'Tac gia da lieu',
    ])
      expect(text).not.toContain(leak);
  });

  it('logs no clinical view and writes nothing (after every request above)', async () => {
    await page('owner', w.k.kB, '?kinds=clinical');
    await page('doctor', w.k.kB);
    expect(await snap()).toEqual(snapshot);
  });
});
