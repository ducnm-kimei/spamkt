// S3-10b (US-CUS-01/02/04; permissions.md §2, §5, §8; CLAUDE.md invariants 1, 2, 5, 7): the
// customer profile over real HTTP. Four permission cases, merged customers followed one step
// within scope, conversations by the chat scope, identities without a Zalo uid or blind index,
// phones always masked, phone-like text masked without customer.phone.full, display-only flags,
// and no skin/health keys.
import { customerDetailSchema, type CustomerDetail } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  ACCOUNT_NAME,
  buildProfileWorld,
  type Key,
  PHONE_FORMS,
  problemOf,
  type ProfileWorld,
  request,
  ZALO_NAME,
  ZALO_UID,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const get = (key: Key, id: string) => request(w, key, 'GET', `/customers/${id}`);
async function profile(key: Key, id: string): Promise<CustomerDetail> {
  const reply = await get(key, id);
  expect(reply.status, reply.text).toBe(200);
  return customerDetailSchema.parse(json(reply.text));
}
async function sameMisses(calls: [Key, string][]) {
  const replies = [];
  for (const [key, id] of calls) replies.push(await get(key, id));
  for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const reply of replies) expect(problemOf(reply.text)).toEqual(first);
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-detail');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('GET /customers/:id', () => {
  it('four cases: in scope 200, no customer.view 403, out of scope / other tenant / malformed 404', async () => {
    const own = await profile('owner', w.k.kB);
    expect(own).toMatchObject({
      id: w.k.kB,
      mergedFromId: null,
      version: 1,
      fullName: 'Nguyễn Thị Hồng',
      birthDate: '1990-02-28',
      gender: 'female',
      tier: 'vip',
      stage: 'booked',
      source: 'zalo',
      primaryBranch: { id: w.B, name: 'Branch B' },
    });
    expect(own.assignees).toEqual([
      { userId: w.actors.ktvB.userId, name: 'Staff ktvB', kind: 'technician' },
    ]);
    expect(own.tags.map((t) => [t.name, t.archived])).toEqual([
      ['Alpha', false],
      ['Old', true],
    ]);
    expect((await profile('mgrB', w.k.kB)).id).toBe(w.k.kB);
    // S15-06a (ADR 0003 M6): Quản lý holds customer.view at all, so branch C is in scope.
    expect((await profile('mgrB', w.k.kC)).id).toBe(w.k.kC);
    expect((await profile('saleB', w.k.kSale)).id).toBe(w.k.kSale);
    const denied = await get('chatOnly', w.k.kB);
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    expect(denied.text).not.toContain('Hồng');
    await sameMisses([
      ['saleB', w.k.kB],
      ['saleB', w.k.kC],
      ['owner', w.k.kForeign],
      ['ownerT2', w.k.kB],
      ['owner', 'not-a-uuid'],
      ['owner', uuidv7()],
    ]);
  });

  it('a merged customer resolves one step to the kept profile within scope', async () => {
    for (const key of ['owner', 'mgrB'] as const) {
      const body = await profile(key, w.k.kMerged);
      expect(body.id).toBe(w.k.kB);
      expect(body.mergedFromId).toBe(w.k.kMerged);
    }
    await sameMisses([
      ['saleB', w.k.kMerged],
      ['saleB', w.k.kMerged2],
      ['ktvB', w.k.kMerged2],
    ]);
    expect((await profile('owner', w.k.kMerged2)).id).toBe(w.k.kC);
    expect((await profile('mgrB', w.k.kMerged2)).id).toBe(w.k.kC); // S15-06a: customer.view all
  });

  it('conversations follow the chat scope; none without chat permissions; never a group', async () => {
    const ids = async (key: Key) => (await profile(key, w.k.kB)).conversations.map((c) => c.id);
    expect(await ids('mgrB')).toEqual([w.cv.cvB]);
    expect(await ids('doctor')).toEqual([w.cv.cvB, w.cv.cvC]);
    expect(await ids('owner')).toEqual([w.cv.cvB, w.cv.cvC]);
    expect(await ids('viewAll')).toEqual([]);
    const own = await profile('owner', w.k.kB);
    expect(own.conversations[0]).toMatchObject({ branchId: w.B, status: 'open' });
    expect(JSON.stringify(own)).not.toContain(w.cv.cvGroup);
  });

  it('identities carry names but never the Zalo uid or a blind index; phones masked', async () => {
    const reply = await get('owner', w.k.kB);
    expect(reply.text).not.toContain(ZALO_UID);
    expect(reply.text).not.toMatch(/value_?bidx/i);
    const body = customerDetailSchema.parse(json(reply.text));
    const zalo = body.identities.find((i) => i.kind === 'zalo');
    expect(zalo).toMatchObject({ channelAccountName: ACCOUNT_NAME, zaloName: ZALO_NAME });
    const phone = body.identities.find((i) => i.kind === 'phone');
    expect(phone).toMatchObject({ phone: '09xx xxx 678' });
    expect(body.phone).toBe('09xx xxx 678');
  });

  it('masks phone-like text even with customer.phone.full; flags are display-only', async () => {
    const sale = await profile('saleB', w.k.kSale);
    expect(sale.displayName).toBe('09xx xxx 321');
    expect(sale.address).toBe('Gọi 09xx xxx 321');
    expect(sale.customFields).toEqual({ note: '09xx xxx 321', visits: 3, vip: true });
    expect(sale.phone).toBe('09xx xxx 321');
    expect(sale.canRevealPhone).toBe(false);
    expect(sale.canEdit).toBe(true);
    const own = await profile('owner', w.k.kSale);
    expect(own.displayName).toBe('09xx xxx 321');
    expect(own.address).toBe('Gọi 09xx xxx 321');
    expect(own.customFields.note).toBe('09xx xxx 321');
    expect(own.phone).toBe('09xx xxx 321');
    expect(own.canRevealPhone).toBe(true);
    expect((await profile('mgrB', w.k.kB)).canRevealPhone).toBe(true);
    expect((await profile('doctor', w.k.kB)).canEdit).toBe(false);
    for (const key of ['saleB', 'ktvB', 'doctor', 'viewAll'] as const) {
      for (const id of [w.k.kB, w.k.kSale]) {
        const reply = await get(key, id);
        for (const form of PHONE_FORMS) expect(reply.text).not.toContain(form);
      }
    }
  });

  it('carries no skin/health keys and is no-store', async () => {
    const reply = await get('owner', w.k.kB);
    expect(reply.headers['cache-control']).toBe('no-store');
    for (const key of ['clinical', 'consent', 'skin', 'notes'])
      expect(Object.keys(json(reply.text))).not.toContain(key);
    expect(reply.text).not.toMatch(/clinical|consent|skin/i);
  });

  // Last: it clears kC's primary branch. Nothing writes NULL before S15-06e (ADR 0003 M19), so
  // the fixture sets it as spa_app under RLS.
  it('a customer without a primary branch: 200 with primaryBranch null, same four cases (S15-06d)', async () => {
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET primary_branch_id = NULL WHERE id = ${w.k.kC}`),
    );
    for (const key of ['owner', 'mgrB'] as const) {
      const body = await profile(key, w.k.kC);
      expect(body).toMatchObject({ id: w.k.kC, primaryBranch: null });
    }
    // A merged id still resolves to the kept customer that has no branch.
    expect(await profile('owner', w.k.kMerged2)).toMatchObject({ id: w.k.kC, primaryBranch: null });
    const denied = await get('chatOnly', w.k.kC);
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    await sameMisses([
      ['saleB', w.k.kC],
      ['ownerT2', w.k.kC],
      ['owner', uuidv7()],
    ]);
  });
});
