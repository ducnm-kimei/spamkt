// A customer list uploaded into a segment, end to end on real HTTP, RLS, Postgres and MinIO
// (segment-import-spec.md): the file match, one lookup per turn, merge / create / staff decision and
// the segment they feed. The gateway is a stub: no Zalo call. Invented names and phones.
import { randomUUID } from 'node:crypto';
import {
  buildSegmentWhere,
  CUSTOMER_MATCH_HEADERS,
  type CustomerMatchImport,
  type CustomerMatchRow,
  type Permission,
  type PhoneLookupResult,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { createFilePurgeHandlers } from '../../src/modules/customer/file-purge.job.js';
import { CUSTOMER_IMPORT_HANDLERS } from '../../src/modules/customer/import/import.job.js';
import { createImportLookupHandlers } from '../../src/modules/customer/import/import-lookup.job.js';
import { workbook } from '../../src/modules/customer/import/import-template.js';
import { LOOKUP_INTERVAL_MS } from '../../src/modules/channel/lookup-pace.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
} from '../customer/customer-profile-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import { signedIn, type SignedIn } from '../support/session-http.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BASE = '/customers/match-imports';
type Runner = Parameters<JobRunner['run']>[1];
type Person = { uid: string; globalId?: string | null; name?: string | null };
let w: ProfileWorld;
let account: string;
let match: JobRunner;
let lookups: JobRunner;
/** job.delay never returns: it ends the run. */
const DELAYED = new Error('DELAYED');
/** Phone -> who has it on Zalo; a status instead of a person is that answer. */
const zalo = new Map<string, Person | 'not_found' | 'failed' | 'rate_limited'>();
const asked: string[] = [];
const profiled: string[] = [];

async function call(who: Key | SignedIn, method: string, path: string, body?: Uint8Array | object) {
  const host = `${who === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`;
  const { request } = await import('node:http');
  const bytes = body instanceof Uint8Array ? body : body && Buffer.from(JSON.stringify(body));
  return new Promise<{ status: number; json: unknown }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: w.server.port,
        path,
        method,
        headers: {
          host,
          origin: `http://${host}`,
          'sec-fetch-site': 'same-origin',
          authorization: `Bearer ${(typeof who === 'string' ? w.actors[who] : who).token}`,
          ...(bytes
            ? {
                'content-type': body instanceof Uint8Array ? XLSX : 'application/json',
                'content-length': String(bytes.byteLength),
              }
            : {}),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text || 'null') as unknown }),
        );
      },
    );
    req.on('error', reject);
    req.end(bytes);
  });
}
type Grant = [Permission, 'all' | 'branch'];
/** A signed-in person of tenant A holding exactly `grants` at one branch or spa-wide. */
async function staff(grants: Grant[]): Promise<SignedIn> {
  const actor = await signedIn(w.ta, `Staff ${word()}`);
  const roleId = uuidv7();
  const atBranch = grants.some(([, scope]) => scope === 'branch');
  await withTenant(w.ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: w.ta, name: word() });
    await tx.insert(rolePermissions).values(
      grants.map(([permissionKey, scope]) => ({
        tenantId: w.ta,
        roleId,
        permissionKey,
        scope,
      })),
    );
    await tx.insert(userBranchRoles).values({
      tenantId: w.ta,
      userId: actor.userId,
      roleId,
      branchId: atBranch ? w.B : null,
    });
  });
  return actor;
}
const q = async <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(w.ta, async (tx) => (await tx.execute<T>(query)).rows);
const context = (delays: number[] = []): Runner => ({
  tenantId: w.ta,
  jobId: uuidv7(),
  finalAttempt: false,
  inTenant: (fn) => withTenant(w.ta, fn),
  delay: async (ms) => {
    delays.push(ms);
    throw DELAYED;
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
/** The account's turn has come. */
const nextTurn = () =>
  asOwnerTenant(w.ta, (c) =>
    c.query(
      `UPDATE customer_import_rows SET lookup_at = lookup_at - interval '10 minutes'
       WHERE tenant_id = $1 AND lookup_at IS NOT NULL`,
      [w.ta],
    ),
  );
async function tick(id: string): Promise<number[]> {
  const delays: number[] = [];
  await lookups.run({ importId: id }, context(delays)).catch((error: unknown) => {
    if (error !== DELAYED) throw error;
  });
  return delays;
}
const upload = (who: Key | SignedIn, importId: string, over: object = {}) =>
  call(who, 'POST', `${BASE}/${importId}/segment`, {
    name: `List ${randomUUID()}`,
    branchId: null,
    channelAccountId: account,
    ...over,
  });
async function preview(rows: string[][], who: Key | SignedIn = 'owner'): Promise<string> {
  const reply = await call(
    who,
    'POST',
    BASE,
    await workbook(
      CUSTOMER_MATCH_HEADERS,
      rows.map((r) => CUSTOMER_MATCH_HEADERS.map((_, i) => r[i] ?? '')),
    ),
  );
  expect(reply.status, JSON.stringify(reply.json)).toBe(201);
  return (reply.json as CustomerMatchImport).id;
}
/** Uploads, confirms into a segment, matches the file, then looks every waiting phone up. */
async function listed(rows: string[][]): Promise<{ id: string; segmentId: string }> {
  const id = await preview(rows);
  const reply = await upload('owner', id);
  expect(reply.status, JSON.stringify(reply.json)).toBe(201);
  await match.run({ importId: id }, context());
  return { id, segmentId: (reply.json as { id: string }).id };
}
async function lookAllUp(id: string): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await nextTurn();
    if ((await tick(id)).length === 0) return;
  }
  throw new Error('LOOKUPS_NEVER_END');
}
const status = async (id: string) =>
  (await call('owner', 'GET', `${BASE}/${id}`)).json as CustomerMatchImport;
const rowsOf = async (id: string, query: string) =>
  (
    (await call('owner', 'GET', `${BASE}/${id}/rows?${query}`)).json as {
      items: CustomerMatchRow[];
    }
  ).items;
async function members(id: string): Promise<string[]> {
  const { sql: where, params } = buildSegmentWhere({ importId: id });
  const { rows } = await asOwnerTenant(w.ta, (c) =>
    c.query<{ id: string }>(
      `SELECT c.id FROM customers c WHERE c.tenant_id = '${w.ta}' AND ${where}`,
      params,
    ),
  );
  return rows.map((r) => r.id);
}
async function customer(over: {
  name?: string;
  alias?: string;
  /** The name the spa typed on Zalo. */
  typed?: string;
  code?: string;
  uid?: string;
  globalId?: string;
}): Promise<string> {
  const id = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, display_name, nickname, customer_code)
      VALUES (${id}, ${w.ta}, 'zalo_sync', ${over.name ?? null}, ${over.alias ?? null}, ${over.code ?? null})`);
    if (over.uid)
      await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, channel_account_id, value)
        VALUES (${uuidv7()}, ${w.ta}, ${id}, 'zalo_uid', ${account}, ${over.uid})`);
    if (over.globalId)
      await tx.execute(sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id)
        VALUES (${w.ta}, ${over.globalId}, ${id}, ${account})`);
  });
  if (over.typed)
    await asOwnerTenant(w.ta, (c) =>
      c.query(
        `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
           display_name, alias_name, is_friend, customer_id, last_synced_at)
         VALUES ($1, $2, $3, 'user', $4, 'Zalo', $5, true, $6, now())`,
        [uuidv7(), w.ta, account, over.uid ?? `u${id}`, over.typed, id],
      ),
    );
  return id;
}
let seq = 0;
const phone = () => `09${String(31000000 + (seq += 1))}`;
const e164 = (p: string) => `+84${p.slice(1)}`;
const word = () => `N${randomUUID().replace(/[^a-f]/gu, '')}`;

beforeAll(async () => {
  w = await buildProfileWorld(`segment-upload-${uuidv7().slice(-8)}`);
  const storage = w.server.app.get(ImportStorage);
  const crypto = w.server.app.get(CryptoService);
  match = CUSTOMER_IMPORT_HANDLERS(storage, crypto)['customer.import']![1] as JobRunner;
  lookups = createImportLookupHandlers({
    storage,
    crypto,
    lookup: async (i): Promise<PhoneLookupResult> => {
      asked.push(i.phone);
      const person = zalo.get(i.phone) ?? 'not_found';
      if (person === 'failed') throw new Error(`provider said ${i.phone}`);
      return (
        typeof person === 'string'
          ? { ...i, status: person }
          : {
              ...i,
              status: 'found',
              uid: person.uid,
              globalId: person.globalId ?? null,
              name: person.name ?? null,
            }
      ) as PhoneLookupResult;
    },
    profile: async ({ uid }) => {
      profiled.push(uid);
      const person = [...zalo.values()].find((p) => typeof p === 'object' && p.uid === uid);
      return typeof person === 'object'
        ? { displayName: person.name ?? null, globalId: person.globalId ?? null }
        : null;
    },
  })['customer.import_lookup']![1] as JobRunner;
  await giveCampaignPlan(w.ta);
  await giveCampaignPlan(w.tb);
  account = (
    await q<{ id: string }>(sql`SELECT channel_account_id AS id FROM customer_identities
      WHERE kind = 'zalo_uid' LIMIT 1`)
  )[0]!.id;
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});
beforeEach(async () => {
  asked.length = 0;
  profiled.length = 0;
  // Yesterday's imports: the daily limits never leak between tests.
  await asOwnerTenant(w.ta, (c) =>
    c.query(
      `UPDATE customer_imports SET created_at = created_at - interval '1 day',
         file_expires_at = file_expires_at - interval '1 day', confirmed_at = confirmed_at - interval '1 day'
       WHERE tenant_id = $1 AND created_at > now() - interval '1 day'`,
      [w.ta],
    ),
  );
});

describe('customer list into a segment', () => {
  it('merges by globalId, creates the unknown, reports no Zalo; the segment grows', async () => {
    const [known, fresh, nobody] = [phone(), phone(), phone()];
    const g = `g${randomUUID()}`;
    const old = await customer({ name: 'Zalo cũ', alias: 'gợi nhớ khác', globalId: g });
    zalo.set(e164(known), { uid: `u${randomUUID()}`, globalId: g, name: 'Zalo mới' });
    zalo.set(e164(fresh), { uid: `u${randomUUID()}`, globalId: `g${randomUUID()}`, name: word() });
    const { id } = await listed([
      ['', `${word()} Mai`, known],
      ['', `${word()} Lan`, fresh],
      ['', `${word()} Cúc`, nobody],
    ]);
    expect(await status(id)).toMatchObject({
      applied: 0,
      reasons: { lookup_waiting: 3 },
      segment: { channelAccountId: account, lookupStatus: 'running' },
    });
    await lookAllUp(id);
    expect(await status(id)).toMatchObject({
      applied: 2,
      matchedBy: { zalo_id: 1, created: 1 },
      reasons: { zalo_not_found: 1 },
      segment: { lookupStatus: 'done' },
    });
    expect(profiled).toEqual([]); // the lookup had the name and the globalId
    const matched = await rowsOf(id, 'outcome=matched');
    expect(matched[0]).toMatchObject({ customer: { id: old }, warning: 'zalo_renamed' });
    const ids = await members(id);
    expect(ids).toHaveLength(2); // the zalo_sync customer included
    expect(ids).toContain(old);
    const created = matched[1]!.customer!.id;
    const [stored] = await q(sql`SELECT source, provisional, full_name LIKE '% Lan' AS named,
        (SELECT count(*)::int FROM customer_identities i WHERE i.customer_id = c.id) AS identities,
        (SELECT count(*)::int FROM outbox_events o WHERE o.event_type = 'customer.created'
          AND o.payload::text LIKE '%' || c.id::text || '%') AS events
      FROM customers c WHERE id = ${created}`);
    expect(stored).toEqual({
      source: 'import',
      provisional: false,
      named: true,
      identities: 2,
      events: 0,
    });
  });

  it('looks one phone up per turn and gives up after two answers without a verdict', async () => {
    const [a, b] = [phone(), phone()];
    zalo.set(e164(a), 'failed').set(e164(b), 'rate_limited');
    const { id } = await listed([
      ['', `${word()} Mai`, a],
      ['', `${word()} Lan`, b],
    ]);
    await nextTurn();
    expect(await tick(id)).toEqual([LOOKUP_INTERVAL_MS]);
    const [wait] = await tick(id); // too early: nothing is asked
    expect(wait).toBeGreaterThan(LOOKUP_INTERVAL_MS - 30_000);
    expect(asked).toEqual([e164(a)]);
    await nextTurn();
    await tick(id); // the untried phone goes first; a full quota costs no attempt
    zalo.set(e164(b), 'not_found');
    await lookAllUp(id);
    expect(asked.filter((p) => p === e164(a))).toHaveLength(2);
    expect((await status(id)).reasons).toEqual({ lookup_failed: 1, zalo_not_found: 1 });
  });

  it('leaves the uncertain to a person, who merges or creates', async () => {
    const [two, code] = [phone(), phone()];
    const shared = word();
    const [first, second] = [
      await customer({ name: shared, alias: 'chị A' }),
      await customer({ name: shared, alias: 'chị B' }),
    ];
    const uid = `u${randomUUID()}`;
    const other = await customer({ name: word(), code: 'KH9001', uid });
    zalo.set(e164(two), { uid: `u${randomUUID()}`, name: shared });
    zalo.set(e164(code), { uid, name: word() });
    const { id } = await listed([
      ['', `${word()} Mai`, two],
      ['KH9002', `${word()} Lan`, code],
    ]);
    await lookAllUp(id);
    const open = await rowsOf(id, 'outcome=unmatched&reason=needs_review');
    expect(open.map((r) => r.candidates.map((c) => c.id))).toEqual([
      [first, second].sort(),
      [other],
    ]);
    expect(open[0]).toMatchObject({ zaloName: shared, candidates: [{ zaloName: shared }, {}] });
    expect(await members(id)).toEqual([]);

    const decide = (row: number, body: object, who: Key = 'owner') =>
      call(who, 'POST', `${BASE}/${id}/rows/${row}/decision`, body);
    expect((await decide(2, { action: 'merge', customerId: other })).status).toBe(409);
    expect((await decide(2, { action: 'merge' })).status).toBe(400);
    expect((await decide(2, { action: 'create' }, 'ownerT2')).status).toBe(404);
    expect((await decide(2, { action: 'merge', customerId: second })).status).toBe(200);
    expect((await decide(2, { action: 'create' })).status).toBe(409);
    expect((await decide(3, { action: 'create' })).status).toBe(200);
    expect(await status(id)).toMatchObject({ applied: 2, matchedBy: { staff: 2 }, reasons: {} });
    const ids = await members(id);
    expect(ids).toContain(second);
    expect(ids).not.toContain(other); // the Zalo id stays with its customer
    const rows = await q(sql`SELECT 1 FROM customer_import_rows
      WHERE import_id = ${id} AND (found_uid IS NOT NULL OR found_name IS NOT NULL)`);
    expect(rows).toEqual([]);
  });

  it('leaves a phone with another name to a person, who joins it or has it looked up', async () => {
    const uid = `u${randomUUID()}`;
    const [one, two, three] = [phone(), phone(), phone()];
    const olds: string[] = [];
    for (const [i, p] of [one, two, three].entries())
      olds.push(await customer({ typed: `${word()} Lan ${p}`, ...(i === 2 ? { uid } : {}) }));
    zalo.set(e164(two), { uid: `u${randomUUID()}`, name: word() });
    zalo.set(e164(three), { uid, name: word() }); // the Zalo of the customer the person refused
    const { id } = await listed([one, two, three].map((p) => ['', `${word()} Mai`, p]));
    expect(await status(id)).toMatchObject({
      reasons: { name_mismatch: 3 },
      segment: { lookupStatus: 'done' },
    });
    const open = await rowsOf(id, 'outcome=unmatched&reason=name_mismatch');
    expect(open.map((r) => r.candidates.map((c) => c.id))).toEqual(olds.map((o) => [o]));

    const decide = async (row: number, body: object, who: Key = 'owner') =>
      (await call(who, 'POST', `${BASE}/${id}/rows/${row}/decision`, body)).status;
    expect(await decide(2, { action: 'lookup' }, 'ownerT2')).toBe(404);
    expect(await decide(2, { action: 'merge', customerId: olds[1] })).toBe(409);
    expect(await decide(2, { action: 'merge', customerId: olds[0] })).toBe(200);
    expect(await decide(2, { action: 'lookup' })).toBe(409);
    expect(await members(id)).toEqual([olds[0]]);

    // Someone else: never created before the phone is looked up.
    expect(await decide(3, { action: 'create' })).toBe(409);
    expect(await decide(3, { action: 'lookup' })).toBe(200);
    expect(await decide(4, { action: 'lookup' })).toBe(200);
    expect(await status(id)).toMatchObject({
      reasons: { lookup_waiting: 2 },
      segment: { lookupStatus: 'running' },
    });
    const jobs = await q(sql`SELECT 1 FROM outbox_events
      WHERE payload::text LIKE '%customer.import_lookup%' AND payload::text LIKE ${`%${id}%`}`);
    expect(jobs).toHaveLength(1); // nothing was looked up before; started once, not per row
    await lookAllUp(id);
    expect(await status(id)).toMatchObject({
      applied: 2,
      matchedBy: { staff: 1, created: 1 },
      reasons: { needs_review: 1 },
      segment: { lookupStatus: 'done' },
    });
    const ids = await members(id);
    expect(ids).toHaveLength(2);
    for (const old of olds.slice(1)) expect(ids).not.toContain(old);
    const [again] = await rowsOf(id, 'outcome=unmatched&reason=needs_review');
    expect(again!.candidates.map((c) => c.id)).toEqual([olds[2]]);
  });

  it('never joins a refused customer by itself, also after a merge', async () => {
    const p = phone();
    const uid = `u${randomUUID()}`;
    const refused = await customer({ typed: `${word()} Lan ${p}` });
    const kept = await customer({ name: `${word()} Hoa`, uid });
    zalo.set(e164(p), { uid, name: word() });
    const { id } = await listed([['', `${word()} Mai`, p]]);
    const reply = await call('owner', 'POST', `${BASE}/${id}/rows/2/decision`, {
      action: 'lookup',
    });
    expect(reply.status).toBe(200);
    await asOwnerTenant(w.ta, (c) =>
      c.query('UPDATE customers SET merged_into_id = $2, merged_at = now() WHERE id = $1', [
        refused,
        kept,
      ]),
    );
    await lookAllUp(id);
    expect((await status(id)).reasons).toEqual({ needs_review: 1 });
    expect(await members(id)).toEqual([]);
  });

  it('decides no row before the file match is over', async () => {
    const p = phone();
    const old = await customer({ typed: `${word()} Lan ${p}` });
    const id = await preview([['', `${word()} Mai`, p]]);
    expect((await upload('owner', id)).status).toBe(201);
    for (const body of [{ action: 'merge', customerId: old }, { action: 'lookup' }])
      expect((await call('owner', 'POST', `${BASE}/${id}/rows/2/decision`, body)).status).toBe(409);
    await match.run({ importId: id }, context());
    expect((await status(id)).reasons).toEqual({ name_mismatch: 1 });
  });

  it('looks up a name several customers share: an id decides, else a person', async () => {
    const [known, unsure, nobody] = [phone(), phone(), phone()];
    const [mai, lan] = [`${word()} Mai`, `${word()} Lan`];
    const uid = `u${randomUUID()}`;
    const [, second] = [await customer({ name: mai }), await customer({ name: mai, uid })];
    const lans = [await customer({ name: lan }), await customer({ name: lan })].sort();
    zalo.set(e164(known), { uid, name: word() });
    zalo.set(e164(unsure), { uid: `u${randomUUID()}`, name: word() });
    const { id } = await listed([
      ['', mai, known],
      ['', lan, unsure],
      ['', lan, nobody],
      [`ZQ${Date.now()}`, lan, ''],
    ]);
    // Without a phone there is nothing to look up.
    expect((await status(id)).reasons).toEqual({ lookup_waiting: 3, name_many: 1 });
    await lookAllUp(id);
    expect(await status(id)).toMatchObject({
      matchedBy: { zalo_id: 1 },
      reasons: { needs_review: 1, zalo_not_found: 1, name_many: 1 },
    });
    expect(await members(id)).toEqual([second]);
    const [open] = await rowsOf(id, 'outcome=unmatched&reason=needs_review');
    expect(open!.candidates.map((c) => c.id)).toEqual(lans);
    const reply = await call('owner', 'POST', `${BASE}/${id}/rows/${open!.row}/decision`, {
      action: 'merge',
      customerId: lans[1],
    });
    expect(reply.status).toBe(200);
    expect(await members(id)).toContain(lans[1]);
  });

  it('creates the customer when nobody is left to join', async () => {
    const p = phone();
    const lan = `${word()} Lan`;
    // Two namesakes, each another person on Zalo.
    const olds = [
      await customer({ name: lan, globalId: `g${randomUUID()}` }),
      await customer({ name: lan, globalId: `g${randomUUID()}` }),
    ];
    zalo.set(e164(p), { uid: `u${randomUUID()}`, globalId: `g${randomUUID()}`, name: word() });
    const { id } = await listed([['', lan, p]]);
    await lookAllUp(id);
    expect(await status(id)).toMatchObject({ applied: 1, matchedBy: { created: 1 }, reasons: {} });
    const [made] = await members(id);
    expect(made).toBeDefined();
    expect(olds).not.toContain(made);
  });

  it('leaves the row to a person when some namesakes were left out of the list', async () => {
    const p = phone();
    const lan = `${word()} Lan`;
    for (let i = 0; i < 10; i += 1) await customer({ name: lan, globalId: `g${randomUUID()}` });
    zalo.set(e164(p), { uid: `u${randomUUID()}`, globalId: `g${randomUUID()}`, name: word() });
    const { id } = await listed([['', lan, p]]);
    await lookAllUp(id);
    expect((await status(id)).reasons).toEqual({ needs_review: 1 });
  });

  it('shows both customers of a conflict and keeps the choice of the person', async () => {
    const p = phone();
    const [g, uid] = [`g${randomUUID()}`, `u${randomUUID()}`];
    const byGlobal = await customer({ name: word(), globalId: g });
    const byUid = await customer({ name: word(), uid });
    zalo.set(e164(p), { uid, globalId: g, name: word() });
    const { id } = await listed([['', `${word()} Mai`, p]]);
    await lookAllUp(id);
    const [open] = await rowsOf(id, 'outcome=unmatched&reason=needs_review');
    expect(open!.candidates.map((c) => c.id).sort()).toEqual([byGlobal, byUid].sort());
    const reply = await call('owner', 'POST', `${BASE}/${id}/rows/2/decision`, {
      action: 'merge',
      customerId: byUid,
    });
    expect(reply.status).toBe(200);
    expect(await members(id)).toEqual([byUid]);
    const owners = await q<{ id: string }>(sql`SELECT customer_id::text AS id
      FROM customer_global_ids WHERE global_id = ${g}`);
    expect(owners).toEqual([{ id: byGlobal }]);
  });

  it('compares the name last synced from a friend list, not only the profile', async () => {
    const p = phone();
    const [now, contactUid] = [word(), `u${randomUUID()}`];
    const old = await customer({ name: word() });
    const other = uuidv7();
    await asOwnerTenant(w.ta, async (c) => {
      await c.query(
        `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind)
         SELECT $1, tenant_id, branch_id, 'zalo_personal' FROM channel_accounts WHERE id = $2`,
        [other, account],
      );
      await c.query(
        `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
           display_name, last_synced_at, customer_id, is_friend) VALUES ($1, $2, $3, 'user', $4, $5, now(), $6, true)`,
        [uuidv7(), w.ta, other, contactUid, now, old],
      );
    });
    zalo.set(e164(p), { uid: `u${randomUUID()}`, name: now });
    const { id } = await listed([['', `${word()} Mai`, p]]);
    await lookAllUp(id);
    expect((await status(id)).matchedBy).toEqual({ zalo_name: 1 });
    expect(await members(id)).toEqual([old]);
  });

  it('leaves a namesake with a globalId to a person, unless the lookup proves them different', async () => {
    const [unknown, different] = [phone(), phone()];
    const [one, two] = [word(), word()];
    const old = await customer({ name: one, globalId: `g${randomUUID()}` });
    await customer({ name: two, globalId: `g${randomUUID()}` });
    zalo.set(e164(unknown), { uid: `u${randomUUID()}`, name: one });
    zalo.set(e164(different), {
      uid: `u${randomUUID()}`,
      globalId: `g${randomUUID()}`,
      name: two,
    });
    const { id } = await listed([
      ['', `${word()} Mai`, unknown],
      ['', `${word()} Lan`, different],
    ]);
    await lookAllUp(id);
    expect(await status(id)).toMatchObject({
      matchedBy: { created: 1 },
      reasons: { needs_review: 1 },
    });
    const [open] = await rowsOf(id, 'outcome=unmatched&reason=needs_review');
    expect(open!.candidates.map((c) => c.id)).toEqual([old]);
  });

  it('refuses a foreign list or account, a second confirmation and a hand-made filter', async () => {
    const id = await preview([['', `${word()} Mai`, phone()]]);
    expect((await upload('ownerT2', id)).status).toBe(404);
    expect((await upload('owner', id, { channelAccountId: uuidv7() })).status).toBe(404);
    expect((await upload('owner', id, { name: ' ' })).status).toBe(400);
    const made = await upload('owner', id);
    expect(made.status).toBe(201);
    expect((await upload('owner', id)).status).toBe(409);
    const segment = made.json as { id: string; version: number };
    const filter = { importId: uuidv7() };
    expect(
      (
        await call('owner', 'POST', '/segments', {
          name: word(),
          branchId: null,
          filterVersion: 2,
          filter,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call('owner', 'PATCH', `/segments/${segment.id}`, {
          version: segment.version,
          filterVersion: 2,
          filter,
        })
      ).status,
    ).toBe(400);
    await match.run({ importId: id }, context());
  });

  it('lets only the uploader with customer.import (all) and campaign.create through', async () => {
    const id = await preview([['', `${word()} Mai`, phone()]]);
    const segments = async () => (await q(sql`SELECT id FROM segments`)).length;
    const before = await segments();
    const statusCodes = async (who: SignedIn) => [
      (await upload(who, id)).status,
      (await call(who, 'POST', `${BASE}/${id}/rows/2/decision`, { action: 'create' })).status,
    ];
    const importAll: Grant = ['customer.import', 'all'];
    const campaignAll: Grant = ['campaign.create', 'all'];
    // Same permissions as the uploader, another person of the same spa.
    expect.soft(await statusCodes(await staff([importAll, campaignAll]))).toEqual([404, 404]);
    expect.soft(await statusCodes(await staff([campaignAll]))).toEqual([403, 403]);
    // ADR 0003 M6: customer.import at a branch counts as not granted.
    expect
      .soft(await statusCodes(await staff([['customer.import', 'branch'], campaignAll])))
      .toEqual([403, 403]);
    const noCampaign = await staff([importAll]);
    const own = await preview([['', `${word()} Lan`, phone()]], noCampaign);
    expect((await upload(noCampaign, own)).status).toBe(403);
    expect(await segments()).toBe(before);
    expect(
      await q(sql`SELECT status FROM customer_imports WHERE id IN (${id}::uuid, ${own}::uuid)`),
    ).toEqual([{ status: 'previewed' }, { status: 'previewed' }]);
  });

  it('reports a row that cannot be stored and a job that cannot go on', async () => {
    const [bad, never] = [phone(), phone()];
    const deps = (over: object) =>
      createImportLookupHandlers({
        storage: w.server.app.get(ImportStorage),
        crypto: w.server.app.get(CryptoService),
        lookup: async (i) => ({ ...i, status: 'not_found' }),
        profile: async () => null,
        ...over,
      })['customer.import_lookup']![1] as JobRunner;
    const first = await listed([['', `${word()} Mai`, bad]]);
    const broken = deps({ crypto: { blindIndex: () => Promise.reject(new Error('no key')) } });
    for (let i = 0; i < 2; i += 1) {
      await nextTurn();
      await expect(broken.run({ importId: first.id }, context())).rejects.toBe(DELAYED);
    }
    expect((await status(first.id)).reasons).toEqual({ lookup_failed: 1 });

    const second = await listed([['', `${word()} Lan`, never]]);
    await nextTurn();
    const offline = deps({ storage: { getObject: () => Promise.reject(new Error('offline')) } });
    const run = (finalAttempt: boolean) =>
      offline.run({ importId: second.id }, { ...context(), finalAttempt });
    await expect(run(false)).rejects.toThrow('offline');
    expect((await status(second.id)).segment?.lookupStatus).toBe('running');
    await nextTurn();
    await expect(run(true)).rejects.toBe(DELAYED); // retries spent: it waits, never gives up
    expect((await status(second.id)).segment?.lookupStatus).toBe('running');
  });

  it('forgets what Zalo answered when the file is purged', async () => {
    const p = phone();
    const mai = `${word()} Mai`;
    for (let i = 0; i < 2; i += 1) await customer({ name: mai });
    zalo.set(e164(p), { uid: `u${randomUUID()}`, name: null });
    const { id } = await listed([['', mai, p]]);
    await lookAllUp(id);
    expect((await status(id)).reasons).toEqual({ needs_review: 1 });
    // Kept seven days after the last lookup, then deleted with the open row's Zalo id.
    await asOwnerTenant(w.ta, (c) =>
      c.query(
        `UPDATE customer_imports SET created_at = now() - interval '9 days',
           file_expires_at = now() - interval '1 minute' WHERE id = $1`,
        [id],
      ),
    );
    const purge = createFilePurgeHandlers(w.server.app.get(ImportStorage));
    await (purge['customer.file_purge']![1] as JobRunner).run({ kind: 'import', id }, context());
    expect((await status(id)).reasons).toEqual({ lookup_failed: 1 });
    expect(
      await q(
        sql`SELECT 1 FROM customer_import_rows WHERE import_id = ${id} AND found_uid IS NOT NULL`,
      ),
    ).toEqual([]);
    const late = await call('owner', 'POST', `${BASE}/${id}/rows/2/decision`, { action: 'create' });
    expect(late.status).toBe(409);
  });

  it('stops and reports when the uploaded file is gone', async () => {
    const { id } = await listed([['', `${word()} Mai`, phone()]]);
    await asOwnerTenant(w.ta, (c) =>
      c.query(`UPDATE customer_imports SET file_deleted_at = now() WHERE id = $1`, [id]),
    );
    await nextTurn();
    expect(await tick(id)).toEqual([]);
    expect(asked).toEqual([]);
    expect(await status(id)).toMatchObject({
      reasons: { lookup_failed: 1 },
      segment: { lookupStatus: 'stopped' },
    });
  });

  it('keeps the row when the Zalo account that looks phones up is gone', async () => {
    const p = phone();
    await customer({ typed: `${word()} Lan ${p}` });
    const { id } = await listed([['', `${word()} Mai`, p]]);
    // The last test here: a removed account never comes back.
    await asOwnerTenant(w.ta, (c) =>
      c.query(
        `UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
           removed_at = now(), session_enc = NULL, session_key_version = NULL WHERE id = $1`,
        [account],
      ),
    );
    const reply = await call('owner', 'POST', `${BASE}/${id}/rows/2/decision`, {
      action: 'lookup',
    });
    expect(reply.status).toBe(409);
    expect((await status(id)).reasons).toEqual({ name_mismatch: 1 });
  });
});
