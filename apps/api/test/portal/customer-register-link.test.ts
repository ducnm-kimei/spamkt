// S11-05a; ADR 0003 M13, M17, A1, A17; CLAUDE.md invariants 1, 4, 5. Real spa_app, RLS, advisory
// and row locks; synthetic phones, UIDs and globalIds only (none may reach a log or an error).
import { randomBytes } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { lockAccount } from '../../src/modules/channel/inbound/ingest.js';
import { findOrCreateCustomer } from '../../src/modules/chat/inbound/thread.repository.js';
import { applyMerge } from '../../src/modules/customer/customer-merge.repository.js';
import {
  lockRegisterIdentity,
  type RegisterLinkResult,
  type RegisterProof,
  resolveRegisterLink,
} from '../../src/modules/portal/auth/customer-register-link.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const gid = () => `synthetic-gid-${uuidv7().replaceAll('-', '')}`;
const uidOf = () => `synthetic-uid-${uuidv7().replaceAll('-', '')}`;
const e164 = () => `+849${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function world() {
  const tenantId = await createTestTenant(`Register link ${uuidv7()}`);
  const [branchId, userId, accountId, account2Id] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Owner', ${`${userId}@example.test`}, 'active')`);
    for (const id of [accountId, account2Id])
      expect(
        await createChannelAccount(
          tx,
          { id, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
          2,
        ),
      ).toEqual({ ok: true, id });
  });
  return { tenantId, branchId, userId, accountId, account2Id };
}
type World = Awaited<ReturnType<typeof world>>;

const rows = <T extends Record<string, unknown>>(w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute<T>(query)).rows);

type Seed = {
  name?: string;
  phone?: { e164: string; bidx: Buffer };
  uids?: { accountId: string; uid: string }[];
  g?: { value: string; accountId: string };
  provisional?: boolean;
  source?: string;
};
/** A customer with the given identities, written directly. */
async function customer(w: World, seed: Seed = {}) {
  const id = uuidv7();
  await withTenant(w.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name, provisional)
      VALUES (${id}, ${w.tenantId}, ${seed.source ?? 'manual'}, ${seed.name ?? 'Seeded'}, ${seed.provisional ?? false})`);
    if (seed.phone)
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, value_bidx)
        VALUES (${uuidv7()}, ${w.tenantId}, ${id}, 'phone', ${seed.phone.e164}, ${seed.phone.bidx})`);
    for (const { accountId, uid } of seed.uids ?? [])
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, channel_account_id)
        VALUES (${uuidv7()}, ${w.tenantId}, ${id}, 'zalo_uid', ${uid}, ${accountId})`);
    if (seed.g)
      await tx.execute(sql`INSERT INTO customer_global_ids
        (tenant_id, global_id, customer_id, source_channel_account_id)
        VALUES (${w.tenantId}, ${seed.g.value}, ${id}, ${seed.g.accountId})`);
  });
  return id;
}
const newPhone = () => ({ e164: e164(), bidx: randomBytes(32) });

/** A remote proof on account A by default; every field can be overridden. */
function proof(
  w: World,
  over: Partial<RegisterProof> & { phone?: { e164: string; bidx: Buffer } },
) {
  const { phone = newPhone(), ...rest } = over;
  const base: RegisterProof = {
    source: 'remote',
    senderChannelAccountId: w.accountId,
    lookupUid: uidOf(),
    lookupGlobalId: gid(),
    counterCustomerId: null,
    phoneBidx: phone.bidx,
    phoneE164: new Sensitive(phone.e164),
  };
  return { ...base, ...rest };
}
const counterProof = (w: World, counterCustomerId: string, phone = newPhone()) =>
  proof(w, {
    phone,
    source: 'counter',
    senderChannelAccountId: null,
    lookupUid: null,
    lookupGlobalId: null,
    counterCustomerId,
  });

const register = (w: World, p: RegisterProof, name = 'New Name') =>
  withTenant(w.tenantId, async (tx) => {
    await lockRegisterIdentity(tx, p);
    return resolveRegisterLink(tx, p, name);
  });
const linked = (result: RegisterLinkResult) => {
  if (result.kind !== 'linked') throw new Error(`expected linked, got ${result.reason}`);
  return result;
};

const identities = (w: World, customerId: string) =>
  rows<{ kind: string; value: string; channel_account_id: string | null }>(
    w,
    sql`SELECT kind, value, channel_account_id FROM customer_identities
      WHERE customer_id = ${customerId} ORDER BY kind, channel_account_id, value`,
  );
const globalIds = (w: World) =>
  rows<{ global_id: string; customer_id: string }>(
    w,
    sql`SELECT global_id, customer_id FROM customer_global_ids ORDER BY global_id`,
  );
const conflicts = (w: World) =>
  rows<{
    kind: string;
    customer_id: string;
    other_customer_id: string;
    channel_account_id: string | null;
  }>(
    w,
    sql`SELECT kind, customer_id, other_customer_id, channel_account_id
      FROM customer_identity_conflicts WHERE status = 'open' ORDER BY kind, customer_id, other_customer_id`,
  );
/** Everything a refused or conflicting register must leave untouched. */
async function snapshot(w: World) {
  const [customers, ids, globals, merges] = await Promise.all([
    rows(w, sql`SELECT id, full_name, version, updated_at FROM customers ORDER BY id`),
    rows(w, sql`SELECT id, customer_id, updated_at FROM customer_identities ORDER BY id`),
    rows(w, sql`SELECT global_id, customer_id FROM customer_global_ids ORDER BY global_id`),
    rows(w, sql`SELECT id FROM customer_merges ORDER BY id`),
  ]);
  return JSON.stringify({ customers, ids, globals, merges });
}
const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]);

describe('resolveRegisterLink', () => {
  it('links the phone owner, adds the UID and globalId and never writes the name', async () => {
    const w = await world();
    const phone = newPhone();
    const x = await customer(w, { name: 'Existing', phone });
    const p = proof(w, { phone });
    const result = linked(await register(w, p, 'Typed By Customer'));
    expect(result).toEqual({
      kind: 'linked',
      customerId: x,
      via: 'phone',
      phoneAdded: false,
      uidAdded: true,
      globalIdAdded: true,
    });
    expect(await identities(w, x)).toEqual(
      expect.arrayContaining([
        { kind: 'zalo_uid', value: p.lookupUid, channel_account_id: w.accountId },
      ]),
    );
    expect(await globalIds(w)).toEqual([{ global_id: p.lookupGlobalId, customer_id: x }]);
    expect(await rows(w, sql`SELECT full_name FROM customers WHERE id = ${x}`)).toEqual([
      { full_name: 'Existing' },
    ]);
  });

  it('joins an untouched zalo_sync stranger holding the UID to the phone owner', async () => {
    const w = await world();
    const phone = newPhone();
    const x = await customer(w, { name: 'Existing', phone });
    const p = proof(w, { phone });
    const s = await customer(w, {
      provisional: true,
      source: 'zalo_sync',
      uids: [{ accountId: w.accountId, uid: p.lookupUid! }],
      g: { accountId: w.accountId, value: p.lookupGlobalId! },
    });
    expect(linked(await register(w, p))).toMatchObject({ customerId: x, via: 'phone' });
    expect(await conflicts(w)).toEqual([]);
    expect(await rows(w, sql`SELECT merged_into_id AS m FROM customers WHERE id = ${s}`)).toEqual([
      { m: x },
    ]);
  });

  it('merges nothing when the phone owner holds another globalId (the number changed hands)', async () => {
    const w = await world();
    const phone = newPhone();
    await customer(w, { phone, g: { accountId: w.accountId, value: gid() } });
    const p = proof(w, { phone });
    await customer(w, {
      provisional: true,
      source: 'zalo_sync',
      uids: [{ accountId: w.accountId, uid: p.lookupUid! }],
    });
    const before = await snapshot(w);
    expect(await register(w, p)).toEqual({ kind: 'conflict', reason: 'owners_differ' });
    expect(await snapshot(w)).toBe(before);
  });

  it('follows a merge: a phone on Y merged into X links X', async () => {
    const w = await world();
    const phone = newPhone();
    const x = await customer(w, { name: 'Kept' });
    const y = await customer(w, { name: 'Merged', phone });
    await withTenant(w.tenantId, (tx) =>
      applyMerge(tx, { keptId: x, mergedId: y, actor: { kind: 'user', userId: w.userId } }),
    );
    const result = linked(await register(w, proof(w, { phone })));
    expect(result).toMatchObject({ customerId: x, via: 'phone' });
  });

  it('links the owner of the UID on the sender account and adds the phone and globalId', async () => {
    const w = await world();
    const uid = uidOf();
    const x = await customer(w, { uids: [{ accountId: w.accountId, uid }] });
    const p = proof(w, { lookupUid: uid });
    expect(linked(await register(w, p))).toEqual({
      kind: 'linked',
      customerId: x,
      via: 'zalo_uid',
      phoneAdded: true,
      uidAdded: false,
      globalIdAdded: true,
    });
    expect(await identities(w, x)).toContainEqual({
      kind: 'phone',
      value: p.phoneE164.reveal(),
      channel_account_id: null,
    });
  });

  it('never matches a UID that exists only on another account', async () => {
    const w = await world();
    const uid = uidOf();
    const other = await customer(w, { uids: [{ accountId: w.account2Id, uid }] });
    const result = linked(await register(w, proof(w, { lookupUid: uid })));
    expect(result.via).toBe('created');
    expect(result.customerId).not.toBe(other);
    expect(await identities(w, other)).toHaveLength(1);
  });

  it('joins the owner of the globalId and keeps both account-scoped UIDs', async () => {
    const w = await world();
    const g = gid();
    const [uB, u] = [uidOf(), uidOf()];
    const y = await customer(w, {
      uids: [{ accountId: w.account2Id, uid: uB }],
      g: { value: g, accountId: w.account2Id },
    });
    const p = proof(w, { lookupUid: u, lookupGlobalId: g });
    expect(linked(await register(w, p))).toMatchObject({
      customerId: y,
      via: 'global_id',
      phoneAdded: true,
      uidAdded: true,
      globalIdAdded: false,
    });
    expect(await rows(w, sql`SELECT count(*)::int AS n FROM customers`)).toEqual([{ n: 1 }]);
    expect(await identities(w, y)).toEqual(
      expect.arrayContaining([
        { kind: 'zalo_uid', value: uB, channel_account_id: w.account2Id },
        { kind: 'zalo_uid', value: u, channel_account_id: w.accountId },
        { kind: 'phone', value: p.phoneE164.reveal(), channel_account_id: null },
      ]),
    );
  });

  it.each([[null], [''], ['bad g!']])(
    'treats the globalId %j as missing and uses the phone and UID paths',
    async (bad) => {
      const w = await world();
      const phone = newPhone();
      const byPhone = await customer(w, { phone });
      expect(linked(await register(w, proof(w, { phone, lookupGlobalId: bad })))).toMatchObject({
        customerId: byPhone,
        via: 'phone',
        uidAdded: true,
        globalIdAdded: false,
      });
      const uid = uidOf();
      const byUid = await customer(w, { uids: [{ accountId: w.accountId, uid }] });
      expect(
        linked(await register(w, proof(w, { lookupUid: uid, lookupGlobalId: bad }))),
      ).toMatchObject({ customerId: byUid, via: 'zalo_uid', globalIdAdded: false });
      expect(await globalIds(w)).toEqual([]);
    },
  );

  it('creates a customer_app profile with its identities and an id-only event', async () => {
    const w = await world();
    const p = proof(w, {});
    const result = linked(await register(w, p, 'Nguyen Thi A'));
    expect(result).toMatchObject({
      via: 'created',
      phoneAdded: true,
      uidAdded: true,
      globalIdAdded: true,
    });
    expect(
      await rows(
        w,
        sql`SELECT source, provisional, full_name FROM customers WHERE id = ${result.customerId}`,
      ),
    ).toEqual([{ source: 'customer_app', provisional: false, full_name: 'Nguyen Thi A' }]);
    expect(await identities(w, result.customerId)).toHaveLength(2);
    expect(await globalIds(w)).toEqual([
      { global_id: p.lookupGlobalId, customer_id: result.customerId },
    ]);
    const events = await rows<{ payload: unknown }>(
      w,
      sql`SELECT payload FROM outbox_events WHERE event_type = 'customer.created'
        AND payload->>'customerId' = ${result.customerId}`,
    );
    expect(events.map((e) => e.payload)).toEqual([
      { customerId: result.customerId, source: 'customer_app' },
    ]);
  });

  it('creates a nameless manual customer for a staff lookup (S34-02c)', async () => {
    const w = await world();
    const p = proof(w, {});
    const result = linked(
      await withTenant(w.tenantId, async (tx) => {
        await lockRegisterIdentity(tx, p);
        return resolveRegisterLink(tx, p, null, 'manual');
      }),
    );
    expect(result).toMatchObject({ via: 'created', phoneAdded: true, uidAdded: true });
    expect(
      await rows(w, sql`SELECT source, full_name FROM customers WHERE id = ${result.customerId}`),
    ).toEqual([{ source: 'manual', full_name: null }]);
    const events = await rows<{ payload: unknown }>(
      w,
      sql`SELECT payload FROM outbox_events WHERE event_type = 'customer.created'
        AND payload->>'customerId' = ${result.customerId}`,
    );
    expect(events.map((e) => e.payload)).toEqual([
      { customerId: result.customerId, source: 'manual' },
    ]);
  });

  it('adds no UID row when the sender account is removed', async () => {
    const w = await world();
    await asOwnerTenant(w.tenantId, (c) =>
      c.query(
        `UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
           removed_at = now() WHERE id = $1`,
        [w.accountId],
      ),
    );
    const result = linked(await register(w, proof(w, {})));
    expect(result).toMatchObject({ via: 'created', uidAdded: false });
    expect(await identities(w, result.customerId)).toEqual([
      expect.objectContaining({ kind: 'phone' }),
    ]);
  });

  describe('owners differ', () => {
    type Setup = (
      w: World,
    ) => Promise<{ proof: RegisterProof; expected: [string, string, string][] }>;
    // [kind, a, b]: the two owners of one differing pair; the repository stores them min first.
    const cases: [string, Setup][] = [
      [
        'phone and UID',
        async (w) => {
          const [phone, uid] = [newPhone(), uidOf()];
          const cp = await customer(w, { phone });
          const cu = await customer(w, { uids: [{ accountId: w.accountId, uid }] });
          return {
            proof: proof(w, { phone, lookupUid: uid }),
            expected: [['phone', cp, cu]],
          };
        },
      ],
      [
        'phone and globalId',
        async (w) => {
          const [phone, g] = [newPhone(), gid()];
          const cp = await customer(w, { phone });
          const cg = await customer(w, { g: { value: g, accountId: w.accountId } });
          return {
            proof: proof(w, { phone, lookupGlobalId: g }),
            expected: [['global_id', cp, cg]],
          };
        },
      ],
      [
        'UID and globalId',
        async (w) => {
          const [uid, g] = [uidOf(), gid()];
          const cu = await customer(w, { uids: [{ accountId: w.accountId, uid }] });
          const cg = await customer(w, { g: { value: g, accountId: w.accountId } });
          return {
            proof: proof(w, { lookupUid: uid, lookupGlobalId: g }),
            expected: [['global_id', cu, cg]],
          };
        },
      ],
      [
        'all three',
        async (w) => {
          const [phone, uid, g] = [newPhone(), uidOf(), gid()];
          const cp = await customer(w, { phone });
          const cu = await customer(w, { uids: [{ accountId: w.accountId, uid }] });
          const cg = await customer(w, { g: { value: g, accountId: w.accountId } });
          return {
            proof: proof(w, { phone, lookupUid: uid, lookupGlobalId: g }),
            expected: [
              ['phone', cp, cu],
              ['global_id', cp, cg],
              ['global_id', cu, cg],
            ],
          };
        },
      ],
    ];
    it.each(cases)('records one open row per differing pair: %s', async (_name, setup) => {
      const w = await world();
      const { proof: p, expected } = await setup(w);
      const before = await snapshot(w);
      expect(await register(w, p)).toEqual({ kind: 'conflict', reason: 'owners_differ' });
      expect(await snapshot(w)).toBe(before);
      const want = expected.map(([kind, a, b]) => {
        const [customerId, other] = pair(a, b);
        return {
          kind,
          customer_id: customerId,
          other_customer_id: other,
          channel_account_id: w.accountId,
        };
      });
      const got = await conflicts(w);
      expect(got).toHaveLength(expected.length);
      expect(got).toEqual(expect.arrayContaining(want));
      // A rerun adds no duplicate row and still changes nothing else.
      expect(await register(w, p)).toEqual({ kind: 'conflict', reason: 'owners_differ' });
      expect(await conflicts(w)).toHaveLength(expected.length);
      expect(await snapshot(w)).toBe(before);
    });
  });

  it('refuses a second UID on the same account without writing or recording anything', async () => {
    const w = await world();
    const phone = newPhone();
    const x = await customer(w, { phone, uids: [{ accountId: w.accountId, uid: uidOf() }] });
    const before = await snapshot(w);
    expect(await register(w, proof(w, { phone }))).toEqual({
      kind: 'conflict',
      reason: 'uid_other',
    });
    expect(await snapshot(w)).toBe(before);
    expect(await conflicts(w)).toEqual([]);
    // A UID held only on the other account is no conflict.
    const phone2 = newPhone();
    const x2 = await customer(w, {
      phone: phone2,
      uids: [{ accountId: w.account2Id, uid: uidOf() }],
    });
    expect(linked(await register(w, proof(w, { phone: phone2 })))).toMatchObject({
      customerId: x2,
      uidAdded: true,
    });
    expect(x2).not.toBe(x);
  });

  it('refuses a second globalId without writing or recording anything', async () => {
    const w = await world();
    const phone = newPhone();
    await customer(w, { phone, g: { value: gid(), accountId: w.accountId } });
    const before = await snapshot(w);
    expect(await register(w, proof(w, { phone }))).toEqual({
      kind: 'conflict',
      reason: 'global_id_other',
    });
    expect(await snapshot(w)).toBe(before);
    expect(await conflicts(w)).toEqual([]);
  });

  it('keeps the phone of a UID owner that already has another one', async () => {
    const w = await world();
    const uid = uidOf();
    const x = await customer(w, { phone: newPhone(), uids: [{ accountId: w.accountId, uid }] });
    const p = proof(w, { lookupUid: uid });
    expect(linked(await register(w, p))).toMatchObject({
      customerId: x,
      via: 'zalo_uid',
      phoneAdded: false,
    });
    expect(
      (await identities(w, x)).filter(
        (i) => i.kind === 'phone' && i.value === p.phoneE164.reveal(),
      ),
    ).toEqual([]);
  });

  describe('counter proof', () => {
    it('adds the phone to the counter customer', async () => {
      const w = await world();
      const c = await customer(w, {});
      const p = counterProof(w, c);
      expect(linked(await register(w, p))).toEqual({
        kind: 'linked',
        customerId: c,
        via: 'counter',
        phoneAdded: true,
        uidAdded: false,
        globalIdAdded: false,
      });
      expect(await identities(w, c)).toEqual([
        { kind: 'phone', value: p.phoneE164.reveal(), channel_account_id: null },
      ]);
    });
    it('follows a merge of the counter customer', async () => {
      const w = await world();
      const x = await customer(w, {});
      const y = await customer(w, {});
      await withTenant(w.tenantId, (tx) =>
        applyMerge(tx, { keptId: x, mergedId: y, actor: { kind: 'user', userId: w.userId } }),
      );
      expect(linked(await register(w, counterProof(w, y)))).toMatchObject({
        customerId: x,
        via: 'counter',
        phoneAdded: true,
      });
    });
    it('adds nothing when the counter customer already owns the phone', async () => {
      const w = await world();
      const phone = newPhone();
      const c = await customer(w, { phone });
      expect(linked(await register(w, counterProof(w, c, phone)))).toMatchObject({
        customerId: c,
        phoneAdded: false,
      });
      expect(await identities(w, c)).toHaveLength(1);
    });
    it('records a conflict with no account when another customer owns the phone', async () => {
      const w = await world();
      const phone = newPhone();
      const wOwner = await customer(w, { phone });
      const c = await customer(w, {});
      const before = await snapshot(w);
      expect(await register(w, counterProof(w, c, phone))).toEqual({
        kind: 'conflict',
        reason: 'owners_differ',
      });
      const [customerId, other] = pair(wOwner, c);
      expect(await conflicts(w)).toEqual([
        {
          kind: 'phone',
          customer_id: customerId,
          other_customer_id: other,
          channel_account_id: null,
        },
      ]);
      expect(await snapshot(w)).toBe(before);
    });
  });

  it('isolates tenants: the same phone, UID and globalId in tenant B stay untouched', async () => {
    const [a, b] = [await world(), await world()];
    const [uid, g] = [uidOf(), gid()];
    const p = proof(a, { lookupUid: uid, lookupGlobalId: g });
    const inB = await customer(b, {
      phone: { e164: p.phoneE164.reveal(), bidx: p.phoneBidx },
      uids: [{ accountId: b.accountId, uid }],
      g: { value: g, accountId: b.accountId },
    });
    const beforeB = await snapshot(b);
    const result = linked(await register(a, p));
    expect(result.via).toBe('created');
    expect(result.customerId).not.toBe(inB);
    expect(await snapshot(b)).toBe(beforeB);
    expect(await rows(a, sql`SELECT count(*)::int AS n FROM customers`)).toEqual([{ n: 1 }]);
  });

  it('serializes two concurrent registers of one proof into one customer', async () => {
    const w = await world();
    const p = proof(w, {});
    const results = (await Promise.all([register(w, p), register(w, p)])).map(linked);
    expect(results.map((r) => r.via).sort()).toEqual(['created', 'phone']);
    expect(results[0]!.customerId).toBe(results[1]!.customerId);
    expect(await rows(w, sql`SELECT count(*)::int AS n FROM customers`)).toEqual([{ n: 1 }]);
    expect(await identities(w, results[0]!.customerId)).toHaveLength(2);
  }, 30_000);

  describe('against message ingest on the same UID', () => {
    const ingest = (w: World, uid: string, hold: number) =>
      withTenant(w.tenantId, async (tx) => {
        const locked = await lockAccount(tx, w.accountId, 'event');
        const id = await findOrCreateCustomer(tx, locked, uid, 'Message');
        await sleep(hold);
        return id;
      });
    const registerHeld = (w: World, p: RegisterProof, hold: number) =>
      withTenant(w.tenantId, async (tx) => {
        await lockRegisterIdentity(tx, p);
        const result = await resolveRegisterLink(tx, p, 'New Name');
        await sleep(hold);
        return result;
      });
    const check = async (w: World, uid: string) => {
      const owners = await rows<{ customer_id: string }>(
        w,
        sql`SELECT customer_id FROM customer_identities
          WHERE kind = 'zalo_uid' AND channel_account_id = ${w.accountId} AND value = ${uid}`,
      );
      expect(owners).toHaveLength(1);
      return owners[0]!.customer_id;
    };
    it('ingest first, register second', async () => {
      const w = await world();
      const uid = uidOf();
      const [fromIngest, result] = await Promise.all([
        ingest(w, uid, 300),
        sleep(60).then(() => register(w, proof(w, { lookupUid: uid }))),
      ]);
      expect(linked(result)).toMatchObject({ customerId: fromIngest, via: 'zalo_uid' });
      expect(await check(w, uid)).toBe(fromIngest);
    }, 30_000);
    it('register first, ingest second', async () => {
      const w = await world();
      const uid = uidOf();
      const p = proof(w, { lookupUid: uid });
      const [result, fromIngest] = await Promise.all([
        registerHeld(w, p, 300),
        sleep(60).then(() => ingest(w, uid, 0)),
      ]);
      expect(linked(result).customerId).toBe(fromIngest);
      expect(await check(w, uid)).toBe(fromIngest);
      expect(await rows(w, sql`SELECT count(*)::int AS n FROM customers`)).toEqual([{ n: 1 }]);
    }, 30_000);
  });
});
