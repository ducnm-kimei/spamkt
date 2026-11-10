// S3-13a (US-CUS-07; brainstorm §3; CLAUDE.md invariants 1, 2, 7, 10): GET /customers/:id/timeline
// over real HTTP, spa_app under RLS, permissions reloaded per call. Customer notes are seeded with
// SQL as spa_app (no write API yet). Four cases (customer.view in scope 200, without it 403, out of
// scope / another tenant / malformed the same 404), a merged id followed one step, deleted notes
// left out, phones always masked (customer.phone.full included), a stable cursor over 35 notes
// written at one instant, the kinds filter, and no write of any kind. No external service.
import { customerTimelinePageSchema, maskPhonesInText, type TimelineItem } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json, signedIn } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_FORMS,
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
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
      VALUES (${paged}::uuid, ${w.ta}::uuid, ${w.B}::uuid, 'manual', 'Khach phan trang')`);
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
      await get('mgrB', w.k.kC),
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
