// S3-10d (US-CUS-01/02; permissions.md §5, §8; CLAUDE.md invariants 1, 2, 3, 6, 7, 8): POST
// /customers over real HTTP. S15-07 (ADR 0003 M6/M19): no primary branch, `primaryBranchId` is
// rejected (400); customer.edit and a customer.view scope that reads the new
// customer back: `all`, or `assigned` (the creator becomes the customer's sale: history row, audit
// in the same transaction, sees it in the list); `branch` only is 403 (no history to reach it by).
// A phone is normalized to E.164 with the tenant's blind index (created on first use), always
// masked in the answer; a phone of another customer is 409 PHONE_EXISTS without any id, the whole
// create rolled back. Audit customer.created with flags only; no phone or name in audit_logs,
// outbox payloads or the API log.
import { customerDetailSchema, customerListSchema, maskPhone } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { randomInt } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findOrCreateCustomer } from '../../src/modules/chat/inbound/thread.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_SALE,
  problemOf,
  type ProfileWorld,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
let archivedBranch: string;
let foreignBranch: string;
const MARKER = `Khach ${uuidv7().slice(-8)}`;
const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(
    w.server.port,
    method,
    `${key === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${w.actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const create = (key: Key, body: unknown) => call(key, 'POST', '/customers', body);
const customerExists = async (id: string) =>
  (await inTenant<{ id: string }>(sql`SELECT id FROM customers WHERE id = ${id}`)).length === 1;
const rowsIn = async <T extends Record<string, unknown>>(tenantId: string, query: SQL) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const inTenant = <T extends Record<string, unknown>>(query: SQL) => rowsIn<T>(w.ta, query);
const customerCount = async (tenantId = w.ta) =>
  (await rowsIn<{ n: number }>(tenantId, sql`SELECT count(*)::int AS "n" FROM customers`))[0]!.n;
const auditCount = async (action: string, tenantId = w.ta) =>
  (
    await rowsIn<{ n: number }>(
      tenantId,
      sql`SELECT count(*)::int AS "n" FROM audit_logs WHERE action = ${action}`,
    )
  )[0]!.n;
const eventCount = async () =>
  (
    await inTenant<{ n: number }>(sql`SELECT count(*)::int AS "n" FROM customer_assignee_events`)
  )[0]!.n;
/** A random valid Vietnamese mobile number: E.164, national and the typed form with spaces. */
function newPhone() {
  const rest = String(randomInt(100_000, 999_999));
  const e164 = `+84912${rest}`;
  return { e164, national: `0912${rest}`, typed: `0912 ${rest.slice(0, 3)} ${rest.slice(3)}` };
}
async function created(key: Key, body: Record<string, unknown>) {
  const reply = await create(key, { fullName: MARKER, ...body });
  expect(reply.status, reply.text).toBe(201);
  expect(reply.headers['cache-control']).toBe('no-store');
  return customerDetailSchema.parse(json(reply.text));
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-create');
  archivedBranch = uuidv7();
  await inTenant(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
    VALUES (${archivedBranch}, ${w.ta}, ${`Archived ${archivedBranch}`}, 'archived', now())`);
  foreignBranch = (await rowsIn<{ id: string }>(w.tb, sql`SELECT id FROM branches LIMIT 1`))[0]!.id;
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('POST /customers', () => {
  it('owner and mgrB (view all): 201, persists a manual customer without an assignee', async () => {
    for (const key of ['owner', 'mgrB'] as const) {
      const body = await created(key, { gender: 'female' });
      expect(body).toMatchObject({
        source: 'manual',
        version: 1,
        gender: 'female',
        displayName: null,
        phone: null,
        tier: 'new',
        stage: 'consulting',
        assignees: [],
      });
      expect(await customerExists(body.id)).toBe(true);
      const assignees = await inTenant(
        sql`SELECT 1 FROM customer_assignees WHERE customer_id = ${body.id}`,
      );
      expect(assignees).toEqual([]);
      const audits = await inTenant<{ actorId: string; action: string; after: unknown }>(sql`SELECT
        actor_id AS "actorId", action, after FROM audit_logs WHERE object_id = ${body.id}
        ORDER BY id`);
      expect(audits).toEqual([
        {
          actorId: w.actors[key].userId,
          action: 'customer.created',
          after: { source: 'manual', withPhone: false },
        },
      ]);
    }
  });

  it('accepts an optional customer code and keeps it null when omitted', async () => {
    const withCode = await created('owner', { customerCode: ' KH-42 ' });
    expect(withCode.customerCode).toBe('KH-42');
    const without = await created('owner', {});
    expect(without.customerCode).toBeNull();
    const persisted = await inTenant<{ customerCode: string | null }>(
      sql`SELECT customer_code AS "customerCode" FROM customers WHERE id = ${withCode.id}`,
    );
    expect(persisted).toEqual([{ customerCode: 'KH-42' }]);
  });

  it('rejects primaryBranchId for existing, foreign, random, archived, malformed and null values', async () => {
    const before = await customerCount();
    const audits = await auditCount('customer.created');
    for (const primaryBranchId of [w.B, foreignBranch, uuidv7(), archivedBranch, 'abc', null]) {
      const reply = await create('owner', { fullName: MARKER, primaryBranchId });
      expect(codeOf(reply), JSON.stringify(primaryBranchId)).toBe('400 BAD_REQUEST');
    }
    expect(await customerCount()).toBe(before);
    expect(await auditCount('customer.created')).toBe(audits);
  });

  it('saleB (assigned): 201, becomes the sale assignee and sees the customer in the list', async () => {
    const body = await created('saleB', {});
    expect(await customerExists(body.id)).toBe(true);
    const sale = w.actors.saleB.userId;
    expect(body.assignees).toEqual([expect.objectContaining({ userId: sale, kind: 'sale' })]);
    expect(
      await inTenant(sql`SELECT user_id AS "userId", kind, assigned_by AS "by"
        FROM customer_assignees WHERE customer_id = ${body.id}`),
    ).toEqual([{ userId: sale, kind: 'sale', by: sale }]);
    expect(
      await inTenant(sql`SELECT user_id AS "userId", kind, action, source, actor_user_id AS "actor",
        conversation_id AS "conversationId" FROM customer_assignee_events
        WHERE customer_id = ${body.id}`),
    ).toEqual([
      {
        userId: sale,
        kind: 'sale',
        action: 'assigned',
        source: 'system',
        actor: sale,
        conversationId: null,
      },
    ]);
    const audits = await inTenant<{ action: string; after: unknown; tx: string }>(sql`SELECT
      action, after, xmin::text AS "tx" FROM audit_logs WHERE object_id = ${body.id}
      ORDER BY action`);
    expect(audits.map(({ action, after }) => ({ action, after }))).toEqual([
      { action: 'customer.assignee_added', after: { userId: sale, kind: 'sale', mode: 'auto' } },
      { action: 'customer.created', after: { source: 'manual', withPhone: false } },
    ]);
    // Both (append-only) audit rows were written by one transaction.
    expect(new Set(audits.map((a) => a.tx)).size).toBe(1);
    const listed = customerListSchema.parse(json((await call('saleB', 'GET', '/customers')).text));
    expect(listed.items.map((c) => c.id)).toContain(body.id);
    const profile = await call('saleB', 'GET', `/customers/${body.id}`);
    expect(profile.status, profile.text).toBe(200);
  });

  it('403 without customer.edit, and with customer.view at `branch` only; nothing written', async () => {
    const before = await customerCount();
    const audits = await auditCount('customer.created');
    const replies = [
      await create('doctor', { fullName: MARKER }),
      await create('ktvB', { fullName: MARKER }),
      await create('editB', { fullName: MARKER }),
    ];
    for (const reply of replies) expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
    expect(await customerCount()).toBe(before);
    expect(await auditCount('customer.created')).toBe(audits);
  });

  it.each([
    ['source', { source: 'manual' }],
    ['displayName', { displayName: 'Zalo' }],
    ['tier', { tier: 'vip' }],
    ['customFields', { customFields: {} }],
    ['no fullName', { fullName: undefined }],
    ['a malformed primaryBranchId', { primaryBranchId: 'abc' }],
  ])('a strict body: %s is 400', async (_name, extra) => {
    const before = await customerCount();
    const reply = await create('owner', { fullName: MARKER, ...extra });
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    expect(await customerCount()).toBe(before);
  });
});

describe('phone', () => {
  it('normalized to E.164 with the blind index, masked in the answer, found by a full search', async () => {
    const phone = newPhone();
    const body = await created('owner', { phone: phone.typed });
    expect(body.phone).toBe(maskPhone(phone.e164));
    expect(body.identities).toEqual([
      expect.objectContaining({ kind: 'phone', phone: maskPhone(phone.e164) }),
    ]);
    expect(body.phone).not.toContain(phone.national.slice(-6));
    const crypto = w.server.app.get(CryptoService);
    const rows = await withTenant(w.ta, async (tx) => {
      const index = await crypto.blindIndex(tx, w.ta, new Sensitive(phone.e164), 'phone');
      const found = await tx.execute<{ value: string; bidx: string; n: number }>(sql`SELECT value,
        encode(value_bidx, 'hex') AS "bidx", octet_length(value_bidx) AS "n"
        FROM customer_identities WHERE customer_id = ${body.id} AND kind = 'phone'`);
      return { index, found: found.rows };
    });
    expect(rows.found).toEqual([{ value: phone.e164, bidx: rows.index, n: 32 }]);
    const audits = await inTenant<{ after: unknown }>(sql`SELECT after FROM audit_logs
      WHERE object_id = ${body.id} AND action = 'customer.created'`);
    expect(audits).toEqual([{ after: { source: 'manual', withPhone: true } }]);
    const listed = customerListSchema.parse(
      json((await call('owner', 'GET', `/customers?q=${phone.national}`)).text),
    );
    expect(listed.items.map((c) => c.id)).toEqual([body.id]);
  });

  it('an invalid phone is 400 and creates nothing', async () => {
    const before = await customerCount();
    const reply = await create('owner', { fullName: MARKER, phone: '12ab' });
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    expect(await customerCount()).toBe(before);
  });

  it("another customer's phone: 409 PHONE_EXISTS without its id or name, nothing written", async () => {
    const before = await customerCount();
    const audits = await auditCount('customer.created');
    const assigned = await auditCount('customer.assignee_added');
    const events = await eventCount();
    const national = `0${PHONE_SALE.slice(3)}`;
    const mgr = await create('mgrB', { fullName: MARKER, phone: national });
    const owner = await create('owner', { fullName: MARKER, phone: PHONE_SALE });
    const sale = await create('saleB', { fullName: MARKER, phone: national });
    for (const reply of [mgr, owner, sale]) {
      expect(codeOf(reply)).toBe('409 PHONE_EXISTS');
      expect(reply.text).not.toContain(w.k.kSale);
      expect(reply.text).not.toContain(PHONE_SALE.slice(-6));
    }
    expect(problemOf(owner.text)).toEqual(problemOf(mgr.text));
    expect(Object.keys(problemOf(mgr.text)).sort()).toEqual(
      Object.keys(problemOf(owner.text)).sort(),
    );
    expect(await customerCount()).toBe(before);
    expect(await auditCount('customer.created')).toBe(audits);
    expect(await auditCount('customer.assignee_added')).toBe(assigned);
    expect(await eventCount()).toBe(events);
  });

  it('two concurrent creates with one new phone: one 201, one 409', async () => {
    const phone = newPhone();
    const before = await customerCount();
    const replies = await Promise.all([
      create('owner', { fullName: MARKER, phone: phone.national }),
      create('mgrB', { fullName: MARKER, phone: phone.e164 }),
    ]);
    expect(replies.map(codeOf).sort()).toEqual(['201', '409 PHONE_EXISTS']);
    expect(await customerCount()).toBe(before + 1);
  });

  it("a tenant without a blind-index root gets one on first use; a repeat is 409, another tenant's customer phone is not a conflict", async () => {
    const crypto = w.server.app.get(CryptoService);
    const phone = newPhone();
    const missing = await withTenant(w.tb, (tx) =>
      crypto.blindIndex(tx, w.tb, new Sensitive(phone.e164), 'phone'),
    );
    expect(missing).toBeNull();
    const reply = await create('ownerT2', { fullName: MARKER, phone: phone.typed });
    expect(reply.status, reply.text).toBe(201);
    const again = await create('ownerT2', { fullName: MARKER, phone: phone.national });
    expect(codeOf(again)).toBe('409 PHONE_EXISTS');
    expect(await auditCount('customer.created', w.tb)).toBe(1);
    // Tenant isolation of the phone claim: tenant A's customer phone is free in tenant B.
    const crossTenant = await create('ownerT2', { fullName: MARKER, phone: PHONE_SALE });
    expect(crossTenant.status, crossTenant.text).toBe(201);
    expect(await auditCount('customer.created', w.tb)).toBe(2);
  });
});

describe('no phone or name in audit, outbox or log', () => {
  it('keeps the phone and the name out of audit_logs (every column), outbox and the API log', async () => {
    const phone = newPhone();
    await created('saleB', { phone: phone.typed, address: MARKER });
    const forms = [phone.e164, phone.national, phone.e164.slice(3), MARKER];
    expect(w.logs.length).toBeGreaterThan(0);
    const logs = w.logs.join('\n');
    for (const form of forms) expect(logs).not.toContain(form);
    const rows = await inTenant<{ row: string }>(sql`SELECT row_to_json(a)::text AS "row"
      FROM audit_logs a UNION ALL SELECT payload::text FROM outbox_events`);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) for (const form of forms) expect(row.row).not.toContain(form);
  });
});

describe('a Zalo-ingested customer (S15-06, ADR 0003 M6/M19)', () => {
  /** The ingest seam: the new uid's customer on the branch's account plus its conversation. */
  const ingest = (branchId: string) =>
    withTenant(w.ta, async (tx) => {
      // Explicit columns: spa_app has no grant on every channel_accounts column (select * is 42501),
      // the same list as the ingest lockAccount.
      const { rows } = await tx.execute<{
        id: string;
        tenantId: string;
        branchId: string;
        kind: 'zalo_personal';
        lifecycle: 'active';
        sessionState: 'connected';
        statusReason: null;
        statusChangedAt: Date;
        selfUid: string | null;
      }>(sql`SELECT id, tenant_id AS "tenantId", branch_id AS "branchId", kind, lifecycle,
          session_state AS "sessionState", status_reason AS "statusReason",
          status_changed_at AS "statusChangedAt", self_uid AS "selfUid"
        FROM channel_accounts WHERE branch_id = ${branchId} LIMIT 1`);
      const account = { ...rows[0]!, statusOrderAt: new Date() };
      const uid = `zuid${uuidv7().replaceAll('-', '')}`;
      const customerId = await findOrCreateCustomer(tx, account, uid, null);
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${uuidv7()}, ${w.ta}, ${branchId}, ${account.id}, ${customerId}, 'user',
          ${`thr-${uid}`}, 'open', now(), now())`);
      return customerId;
    });

  it('persists customers reached through the conversation branch', async () => {
    const atB = await ingest(w.B);
    const atC = await ingest(w.C);
    for (const id of [atB, atC]) expect(await customerExists(id)).toBe(true);
    const status = async (key: Key, id: string) =>
      (await call(key, 'GET', `/customers/${id}`)).status;
    // editB: a custom role with customer.view `branch` at B, the account's branch of atB.
    expect(await status('editB', atB)).toBe(200);
    expect(await status('owner', atB)).toBe(200);
    expect(await status('owner', atC)).toBe(200);
    expect(codeOf(await call('editB', 'GET', `/customers/${atC}`))).toBe('404 NOT_FOUND');
  });
});
