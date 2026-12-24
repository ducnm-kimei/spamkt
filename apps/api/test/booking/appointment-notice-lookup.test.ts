// S12-02a (invariants 1, 5, 6, 7; Q-07): the notice phone-lookup job. A customer with no Zalo thread
// is looked up on the branch default account (Z1 of B1) outside any transaction; the uid identity
// lands on that account only; the normal notice path then queues the message. Own lookup stub.
import { randomBytes } from 'node:crypto';
import { v5 as uuidv5 } from 'uuid';
import type { PhoneLookupResult } from '@spamkt/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createNoticeLookupHandlers,
  processNoticeLookup,
  type NoticeLookupData,
  type NoticeLookupFn,
} from '../../src/modules/booking/appointment-notice-lookup.job.js';
import type { Tx } from '../../src/platform/db/index.js';
import { fixture, sql, uuid, withTenant } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let B1: string, B2: string;
const Z1 = uuid(),
  Z2 = uuid(),
  Z3 = uuid();
let day = 0;
let openTxs = 0;
const inTenant = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(f.tenant, fn);
const counted = <T>(fn: (tx: Tx) => Promise<T>) =>
  inTenant(async (tx) => {
    openTxs += 1;
    try {
      return await fn(tx);
    } finally {
      openTxs -= 1;
    }
  });
const noticeKey = (id: string, kind: string) =>
  uuidv5(`${id.toLowerCase()}/${kind}/notice`, uuidv5.URL);

type Call = { tenantId: string; channelAccountId: string; phone: string };
function stub(reply: (i: Call) => Omit<PhoneLookupResult, keyof Call> | Record<string, unknown>) {
  const calls: Call[] = [];
  const openAtCall: number[] = [];
  const fn: NoticeLookupFn = async (i) => {
    calls.push(i);
    openAtCall.push(openTxs);
    return { ...i, ...reply(i) } as PhoneLookupResult;
  };
  return { fn, calls, openAtCall };
}
const found =
  (uid: string, globalId: string | null = null) =>
  () => ({
    status: 'found',
    uid,
    globalId,
  });
const status = (s: string) => () =>
  s === 'failed' ? { status: 'failed', reason: 'provider_error' } : { status: s };

async function account(id: string, branch: string) {
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${id},${f.tenant},${branch},'zalo_personal',${f.actors.owner.userId})`),
  );
}
const phoneOf = () => `+8490${Math.floor(1000000 + Math.random() * 8999999)}`;
async function customer(opts: { phone?: string | null; mergedInto?: string | null } = {}) {
  const id = uuid();
  const mergedInto = opts.mergedInto ?? null;
  await inTenant(async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name,merged_into_id,merged_at)
      VALUES (${id},${f.tenant},'manual','Lookup',${mergedInto},${mergedInto ? new Date() : null})`);
    if (opts.phone !== null)
      await tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx)
        VALUES (${uuid()},${f.tenant},${id},'phone',${opts.phone ?? phoneOf()},${randomBytes(32)})`);
  });
  return id;
}
async function uidIdentity(acc: string, cust: string, uid: string) {
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,channel_account_id,value)
      VALUES (${uuid()},${f.tenant},${cust},'zalo_uid',${acc},${uid})`),
  );
}
async function appointment(cust: string, branch: string, st = 'confirmed') {
  const id = uuid();
  day += 1;
  const start = new Date(Date.parse(f.body.startsAt) + (day + 40) * 86400000);
  const end = new Date(start.getTime() + 1800000);
  const atB1 = branch === B1;
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,
        starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${id},${f.tenant},${cust},${branch},${f.service},
        ${atB1 ? f.actors.staff.userId : f.actors.owner.userId},${atB1 ? f.resource : null},
        ${start},${end},${new Date(end.getTime() + 300000)},${st},'staff',${f.actors.owner.userId})`),
  );
  return id;
}
async function reminder(appointmentId: string, branch: string, st = 'queued') {
  const id = uuid();
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO appointment_reminders(id,tenant_id,branch_id,appointment_id,kind,starts_at,due_at,status)
      SELECT ${id},${f.tenant},${branch},a.id,'reminder_24h',a.starts_at,now(),${st}
      FROM appointments a WHERE a.id=${appointmentId}`),
  );
  return id;
}
const data = (
  appointmentId: string,
  kind: NoticeLookupData['kind'] = 'confirmed',
  more: Partial<NoticeLookupData> = {},
): NoticeLookupData => ({ appointmentId, kind, reminderId: null, reasonCode: null, ...more });
const run = (
  lookup: NoticeLookupFn,
  d: NoticeLookupData,
  attempt = 1,
  tenantId = f.tenant,
  wrap: typeof counted = counted,
) => processNoticeLookup(wrap, lookup, d, { tenantId, attempt });
const rows = <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) =>
  inTenant(async (tx) => (await tx.execute<T>(q)).rows);
const uidsOf = (cust: string) =>
  rows<{ acc: string; value: string }>(
    sql`SELECT channel_account_id::text AS acc, value FROM customer_identities
      WHERE customer_id=${cust} AND kind='zalo_uid' ORDER BY value`,
  );
const messagesOf = (id: string, kind = 'confirmed') =>
  rows<{ text: string; acc: string }>(
    sql`SELECT m.text, c.channel_account_id::text AS acc FROM messages m
      JOIN conversations c ON c.tenant_id=m.tenant_id AND c.id=m.conversation_id
      WHERE m.external_message_id::text=${noticeKey(id, kind)}`,
  );
const flagOf = async (id: string) =>
  (
    await rows<{ f: boolean }>(
      sql`SELECT customer_not_notified AS f FROM appointments WHERE id=${id}`,
    )
  )[0]!.f;
const reminderOf = async (id: string) =>
  (
    await rows<{ status: string; reason: string | null }>(
      sql`SELECT status, reason_code AS reason FROM appointment_reminders WHERE id=${id}`,
    )
  )[0]!;

beforeAll(async () => {
  f = await fixture();
  B1 = f.branch;
  B2 = f.other;
  await account(Z1, B1); // default of B1
  await account(Z2, B1);
  await account(Z3, B2); // default of B2
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO channel_account_branches(tenant_id,channel_account_id,branch_id)
      VALUES (${f.tenant},${Z2},${B2})`),
  );
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${B2},${f.actors.owner.userId}) ON CONFLICT DO NOTHING`),
  );
});
afterAll(async () => {
  await f?.close();
});

it('confirmed, no chat, found: identity on Z1, one message, flag false, no open tx during lookup', async () => {
  const k = await customer();
  const a = await appointment(k, B1);
  const l = stub(found('uid-a'));
  expect(await run(l.fn, data(a))).toBe('done');
  expect(l.calls).toHaveLength(1);
  expect(l.calls[0]!.channelAccountId).toBe(Z1);
  expect(l.openAtCall).toEqual([0]);
  expect(await uidsOf(k)).toEqual([{ acc: Z1, value: 'uid-a' }]);
  expect(await messagesOf(a)).toHaveLength(1);
  expect(await flagOf(a)).toBe(false);
  // rerun: the thread exists now, no second lookup, still one identity and message
  expect(await run(l.fn, data(a))).toBe('done');
  expect(l.calls).toHaveLength(1);
  expect(await uidsOf(k)).toHaveLength(1);
  expect(await messagesOf(a)).toHaveLength(1);
});

it('found with a globalId: recorded for the account, the CRM customer is not silently merged', async () => {
  const k = await customer();
  const other = await customer();
  const g = `g-${uuid()}`;
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO customer_global_ids(tenant_id,global_id,customer_id,source_channel_account_id)
      VALUES (${f.tenant},${g},${other},${Z3})`),
  );
  const a = await appointment(k, B1);
  expect(await run(stub(found('uid-g', g)).fn, data(a))).toBe('done');
  const [own] = await rows<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM customers WHERE id=${k} AND merged_into_id IS NULL`,
  );
  expect(own!.n).toBe(1);
  const g1 = await rows<{ c: string }>(
    sql`SELECT customer_id::text AS c FROM customer_global_ids WHERE global_id=${g}`,
  );
  const conflicts = await rows<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM customer_identity_conflicts
      WHERE customer_id IN (${k},${other}) OR other_customer_id IN (${k},${other})`,
  );
  expect(g1.some((r) => r.c === other)).toBe(true);
  expect(g1.some((r) => r.c === k)).toBe(false);
  expect(conflicts[0]!.n).toBeGreaterThanOrEqual(1);
  expect(await uidsOf(k)).toEqual([{ acc: Z1, value: 'uid-g' }]);
});

it.each(['not_found', 'blocked'])('%s: no message, flag true, not_notified', async (s) => {
  const k = await customer();
  const a = await appointment(k, B1);
  expect(await run(stub(status(s)).fn, data(a))).toBe('not_notified');
  expect(await messagesOf(a)).toHaveLength(0);
  expect(await flagOf(a)).toBe(true);
});

it.each(['rate_limited', 'failed', 'not_connected'])(
  '%s: retry on attempt 1 and 2, not_notified on 3; the runner throws a fixed error',
  async (s) => {
    const k = await customer();
    const a = await appointment(k, B1);
    const l = stub(status(s));
    for (const attempt of [1, 2]) {
      expect(await run(l.fn, data(a), attempt)).toBe('retry');
      expect(await flagOf(a)).toBe(true); // pending lookup keeps the flag (plan decision 1)
      expect(await messagesOf(a)).toHaveLength(0);
    }
    const handlers = createNoticeLookupHandlers(l.fn);
    const runner = handlers['appointment.notice_lookup']![1] as unknown as {
      run(d: Record<string, unknown>, j: Record<string, unknown>): Promise<void>;
    };
    const err = await runner
      .run({ ...data(a) }, { tenantId: f.tenant, attempt: 1, inTenant: counted })
      .catch((e: unknown) => e as Error);
    expect((err as { code?: string }).code).toBe('JOB_HANDLER_FAILED');
    expect(String((err as Error).message)).not.toMatch(/\d{9}|uid/);
    expect(await run(l.fn, data(a), 3)).toBe('not_notified');
    expect(await flagOf(a)).toBe(true);
    expect(await messagesOf(a)).toHaveLength(0);
  },
);

it('a uid already on another customer of Z1: no identity added, flag true', async () => {
  const owner = await customer();
  await uidIdentity(Z1, owner, 'uid-taken');
  const k = await customer();
  const a = await appointment(k, B1);
  expect(await run(stub(found('uid-taken')).fn, data(a))).toBe('not_notified');
  expect(await uidsOf(k)).toHaveLength(0);
  expect(await flagOf(a)).toBe(true);
});

/** What the contact sweep creates for a named non-friend: provisional, zalo_sync, one UID. */
async function stranger(uid: string, acc = Z1) {
  const id = uuid();
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO customers(id,tenant_id,source,provisional)
      VALUES (${id},${f.tenant},'zalo_sync',true)`),
  );
  await uidIdentity(acc, id, uid);
  return id;
}
const mergedInto = async (id: string) =>
  (
    await rows<{ m: string | null }>(sql`SELECT merged_into_id::text AS m FROM customers
    WHERE id=${id}`)
  )[0]!.m;

it('a uid on an untouched zalo_sync stranger: the stranger joins the phone customer, notice sent', async () => {
  const s = await stranger('uid-stranger');
  // The profile sweep already found its globalId: still nobody touched it.
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO customer_global_ids(tenant_id,global_id,customer_id,source_channel_account_id)
      VALUES (${f.tenant},'g-stranger',${s},${Z1})`),
  );
  const k = await customer();
  const a = await appointment(k, B1);
  expect(await run(stub(found('uid-stranger', 'g-stranger')).fn, data(a))).toBe('done');
  expect(await uidsOf(k)).toEqual([{ acc: Z1, value: 'uid-stranger' }]);
  expect(await mergedInto(s)).toBe(k);
  expect(await messagesOf(a)).toHaveLength(1);
});

const holdsG = (cust: string, g: string) =>
  inTenant((tx) =>
    tx.execute(sql`INSERT INTO customer_global_ids(tenant_id,global_id,customer_id,source_channel_account_id)
      VALUES (${f.tenant},${g},${cust},${Z1})`),
  );

it('a phone that changed hands: the stranger never joins a customer with another globalId', async () => {
  const s = await stranger('uid-new-holder');
  const k = await customer();
  await holdsG(k, 'g-old-holder');
  const a = await appointment(k, B1);
  expect(await run(stub(found('uid-new-holder', 'g-new-holder')).fn, data(a))).toBe('not_notified');
  expect(await mergedInto(s)).toBeNull();
  expect(await messagesOf(a)).toHaveLength(0);
});

it('a globalId owned by a third customer: nothing is merged', async () => {
  const s = await stranger('uid-third');
  const third = await customer();
  await holdsG(third, 'g-third');
  const k = await customer();
  const a = await appointment(k, B1);
  expect(await run(stub(found('uid-third', 'g-third')).fn, data(a))).toBe('not_notified');
  expect(await mergedInto(s)).toBeNull();
});

it('a stranger staff edited, or one of a customer with another uid on Z1, is never merged', async () => {
  const edited = await stranger('uid-edited');
  await inTenant((tx) =>
    tx.execute(sql`UPDATE customers SET provisional=false WHERE id=${edited}`),
  );
  const k = await customer();
  expect(await run(stub(found('uid-edited')).fn, data(await appointment(k, B1)))).toBe(
    'not_notified',
  );
  expect(await mergedInto(edited)).toBeNull();
  const second = await stranger('uid-second');
  const busy = await customer();
  await uidIdentity(Z1, busy, 'uid-first');
  const { absorbSyncedStranger } = await import('../../src/modules/customer/customer-global-id.js');
  expect(
    await inTenant((tx) =>
      absorbSyncedStranger(tx, {
        keptId: busy,
        strangerId: second,
        accountId: Z1,
        globalId: null,
      }),
    ),
  ).toBe(false);
  expect(await mergedInto(second)).toBeNull();
});

it('a uid only on Z2 (listed, not default): lookup still on Z1, identity on Z1, Z2 untouched', async () => {
  const k = await customer();
  await uidIdentity(Z2, k, 'uid-z2');
  const a = await appointment(k, B1);
  const l = stub(found('uid-z1'));
  expect(await run(l.fn, data(a))).toBe('done');
  expect(l.calls[0]!.channelAccountId).toBe(Z1);
  expect(await uidsOf(k)).toEqual([
    { acc: Z1, value: 'uid-z1' },
    { acc: Z2, value: 'uid-z2' },
  ]);
});

it('a merged customer: lookup with the kept customer phone, identity on the kept', async () => {
  const phone = phoneOf();
  const kept = await customer({ phone });
  const gone = await customer({ phone: null, mergedInto: kept });
  const a = await appointment(gone, B1);
  const l = stub(found('uid-m'));
  expect(await run(l.fn, data(a))).toBe('done');
  expect(l.calls[0]!.phone).toBe(phone);
  expect(await uidsOf(kept)).toEqual([{ acc: Z1, value: 'uid-m' }]);
  expect(await uidsOf(gone)).toHaveLength(0);
});

it('no phone: no lookup, flag true', async () => {
  const k = await customer({ phone: null });
  const a = await appointment(k, B1);
  const l = stub(found('x'));
  expect(await run(l.fn, data(a))).toBe('not_notified');
  expect(l.calls).toHaveLength(0);
  expect(await flagOf(a)).toBe(true);
});

it('the phone changes during the lookup: first run retries, no identity bound', async () => {
  const k = await customer();
  const a = await appointment(k, B1);
  const calls: string[] = [];
  const fn: NoticeLookupFn = async (i) => {
    calls.push(i.phone);
    // spa_app has no UPDATE on value/value_bidx: replace the identity (DELETE + INSERT)
    await inTenant(async (tx) => {
      await tx.execute(
        sql`DELETE FROM customer_identities WHERE customer_id=${k} AND kind='phone'`,
      );
      await tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx)
        VALUES (${uuid()},${f.tenant},${k},'phone',${phoneOf()},${randomBytes(32)})`);
    });
    return { ...i, status: 'found', uid: 'uid-old', globalId: null } as PhoneLookupResult;
  };
  expect(await run(fn, data(a), 1)).toBe('retry');
  expect(await uidsOf(k)).toHaveLength(0);
  expect(await messagesOf(a)).toHaveLength(0);
  expect(await flagOf(a)).toBe(true);
  const l = stub(found('uid-new'));
  expect(await run(l.fn, data(a), 2)).toBe('done');
  expect(l.calls[0]!.phone).not.toBe(calls[0]);
  expect(await uidsOf(k)).toEqual([{ acc: Z1, value: 'uid-new' }]);
});

it('a concurrent ingest takes the uid during the lookup: no raw 23505, not_notified', async () => {
  const k = await customer();
  const rival = await customer();
  const a = await appointment(k, B1);
  const fn: NoticeLookupFn = async (i) => {
    await uidIdentity(Z1, rival, 'uid-rival');
    return { ...i, status: 'found', uid: 'uid-rival', globalId: null } as PhoneLookupResult;
  };
  expect(await run(fn, data(a))).toBe('not_notified');
  expect(await uidsOf(k)).toHaveLength(0);
  expect(await flagOf(a)).toBe(true);
});

it('active branch without a default account: no lookup, flag true', async () => {
  const k = await customer();
  const a = await appointment(k, B1);
  await inTenant((tx) =>
    tx.execute(sql`UPDATE channel_account_branches SET is_default=false
      WHERE branch_id=${B1} AND is_default`),
  );
  try {
    const l = stub(found('x'));
    expect(await run(l.fn, data(a))).toBe('not_notified');
    expect(l.calls).toHaveLength(0);
    expect(await flagOf(a)).toBe(true);
  } finally {
    await inTenant((tx) =>
      tx.execute(sql`UPDATE channel_account_branches SET is_default=true
        WHERE branch_id=${B1} AND channel_account_id=${Z1}`),
    );
  }
});

it('status changed meanwhile, or another tenant: stale, no lookup, no write', async () => {
  const k = await customer();
  const cancelled = await appointment(k, B1, 'cancelled');
  const mine = await appointment(k, B1);
  const l = stub(found('x'));
  expect(await run(l.fn, data(cancelled))).toBe('stale');
  const foreign = await run(l.fn, data(f.foreignAppointment));
  expect(foreign).toBe('stale');
  expect(l.calls).toHaveLength(0);
  expect(await flagOf(mine)).toBe(false);
});

it('rejected: the text holds the fixed reason sentence only', async () => {
  const k = await customer();
  const a = await appointment(k, B1, 'rejected');
  await run(stub(found('uid-r')).fn, data(a, 'rejected', { reasonCode: 'unavailable' }));
  const [m] = await messagesOf(a, 'rejected');
  expect(m!.text).toContain('khung giờ này đã kín lịch');
});

it('reminder found: identity only; not_found: skipped + audit; already skipped: untouched', async () => {
  const k1 = await customer();
  const a1 = await appointment(k1, B1);
  const r1 = await reminder(a1, B1);
  const d1 = data(a1, 'reminder_24h', { reminderId: r1 });
  expect(await run(stub(found('uid-rem')).fn, d1)).toBe('done');
  expect(await uidsOf(k1)).toEqual([{ acc: Z1, value: 'uid-rem' }]);
  expect((await reminderOf(r1)).status).toBe('queued');
  expect(await messagesOf(a1, 'reminder')).toHaveLength(0);

  const k2 = await customer();
  const a2 = await appointment(k2, B1);
  const r2 = await reminder(a2, B1);
  expect(
    await run(stub(status('not_found')).fn, data(a2, 'reminder_24h', { reminderId: r2 })),
  ).toBe('not_notified');
  expect(await reminderOf(r2)).toEqual({ status: 'skipped', reason: 'no_conversation' });
  const [audits] = await rows<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM audit_logs
      WHERE action='appointment_reminder.skipped' AND object_id=${a2}`,
  );
  expect(audits!.n).toBe(1);

  const k3 = await customer();
  const a3 = await appointment(k3, B1);
  const r3 = await reminder(a3, B1, 'skipped');
  const l = stub(found('x'));
  expect(await run(l.fn, data(a3, 'reminder_24h', { reminderId: r3 }))).toBe('stale');
  expect(l.calls).toHaveLength(0);
  expect((await reminderOf(r3)).status).toBe('skipped');
});

it('two concurrent runs for the same customer: one identity, no unique violation', async () => {
  const k = await customer();
  const a = await appointment(k, B1);
  const l = stub(found('uid-race'));
  const results = await Promise.all([run(l.fn, data(a)), run(l.fn, data(a))]);
  expect(results.every((r) => r === 'done')).toBe(true);
  expect(await uidsOf(k)).toEqual([{ acc: Z1, value: 'uid-race' }]);
  expect(await messagesOf(a)).toHaveLength(1);
});

it('removed default account: no lookup, flag true (last: removal is permanent)', async () => {
  await inTenant((tx) =>
    tx.execute(sql`UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',
      removed_at=now() WHERE id=${Z3}`),
  );
  const k = await customer();
  const a = await appointment(k, B2);
  const l = stub(found('x'));
  expect(await run(l.fn, data(a))).toBe('not_notified');
  expect(l.calls).toHaveLength(0);
  expect(await flagOf(a)).toBe(true);
});
