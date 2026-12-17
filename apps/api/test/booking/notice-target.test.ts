// S15-05b (ADR 0003 M10; invariants 1, 4, 5, 6; Q-07): the conversation an appointment notice,
// reminder or proposal goes to, for an appointment at branch B: (1) the preferred conversation,
// (2) the latest 1-1 conversation on an active account listed for B (channel_account_branches,
// last_inbound_at first, nulls last), (3) B's default account when the customer has a zalo_uid
// identity on that very account (the thread is created), (4) nothing -> "Chưa báo khách".
// Seed: B1 = f.branch, B2 = f.other; Z1 created at B1 (default B1), Z2 created at B1 and linked to
// B2, Z3 created at B2 (default B2). A fresh customer per case keeps the cases independent.
import { randomBytes } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { PhoneLookupResult } from '@spamkt/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  queueAppointmentNotice,
  queueReminderNotice,
} from '../../src/modules/booking/appointment-notice.js';
import { processNoticeLookup } from '../../src/modules/booking/appointment-notice-lookup.job.js';
import { resolveNoticeTarget } from '../../src/modules/booking/notice-target.repository.js';
import type { Tx } from '../../src/platform/db/index.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let B1: string, B2: string;
const Z1 = uuid(),
  Z2 = uuid(),
  Z3 = uuid();
const created = new Map<string, string>();
let day = 0;
const hours = (n: number) => new Date(Date.now() - n * 3600000);
const byLink = sql`(SELECT l.conversation_id FROM booking_links l WHERE l.id = a.booking_link_id)`;
const noticeKey = (id: string, kind: string) =>
  uuidv5(`${id.toLowerCase()}/${kind}/notice`, uuidv5.URL);

const inTenant = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(f.tenant, fn);

async function account(id: string, branch: string) {
  created.set(id, branch);
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${id},${f.tenant},${branch},'zalo_personal',${f.actors.owner.userId})`),
  );
}
async function customer(mergedInto: string | null = null) {
  const id = uuid();
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name,merged_into_id,merged_at)
      VALUES (${id},${f.tenant},'manual','Notice target',${mergedInto},
        ${mergedInto === null ? null : new Date()})`),
  );
  return id;
}
async function conv(
  acc: string,
  cust: string,
  at: { inbound: Date | null; last?: Date } = { inbound: null },
) {
  const id = uuid();
  const last = at.last ?? at.inbound ?? new Date();
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,
        customer_id,status,status_at,last_message_at,last_inbound_at)
      VALUES (${id},${f.tenant},${acc},${created.get(acc)!},'user',${uuid()},${cust},'new',${last},${last},${at.inbound})`),
  );
  return id;
}
async function identity(acc: string, cust: string) {
  const uid = `uid-${uuid()}`;
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,channel_account_id,value)
      VALUES (${uuid()},${f.tenant},${cust},'zalo_uid',${acc},${uid})`),
  );
  return uid;
}
async function link(cust: string, branch: string, conversation: string) {
  const id = uuid();
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
      VALUES (${id},${f.tenant},${cust},${branch},${conversation},'booking',${randomBytes(32)},now()+interval '1 day',${f.actors.owner.userId})`),
  );
  return id;
}
/** B1 uses the fixture's performer and room (proposals need them); B2 the owner. */
async function appointment(
  cust: string,
  branch: string,
  opts: { link?: string; status?: string } = {},
) {
  const id = uuid();
  day += 1;
  const start = new Date(Date.parse(f.body.startsAt) + day * 86400000);
  const end = new Date(start.getTime() + 1800000);
  const atB1 = branch === B1;
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,
        starts_at,ends_at,blocked_until,status,source,booking_link_id,consented_at,consent_text_version,created_by)
      VALUES (${id},${f.tenant},${cust},${branch},${f.service},
        ${atB1 ? f.actors.staff.userId : f.actors.owner.userId},${atB1 ? f.resource : null},
        ${start},${end},${new Date(end.getTime() + 300000)},${opts.status ?? 'confirmed'},
        ${opts.link ? 'booking_link' : 'staff'},${opts.link ?? null},${opts.link ? new Date() : null},${opts.link ? 'v1' : null},${opts.link ? null : f.actors.owner.userId})`),
  );
  return { id, start };
}
const resolve = (id: string, preferred: SQL = byLink, tenant = f.tenant) =>
  withTenant(tenant, (tx) => resolveNoticeTarget(tx, id, preferred));
const notify = (id: string, tenant = f.tenant) =>
  withTenant(tenant, (tx) => queueAppointmentNotice(tx, { appointmentId: id, kind: 'confirmed' }));
const conversationsOf = (cust: string) =>
  inTenant(
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          accountId: string;
          threadId: string;
          branchId: string;
          status: string;
          lastMessageId: string | null;
        }>(sql`SELECT id::text, channel_account_id::text AS "accountId", thread_id AS "threadId",
          branch_id::text AS "branchId", status, last_message_id::text AS "lastMessageId"
        FROM conversations WHERE customer_id = ${cust} ORDER BY created_at, id`)
      ).rows,
  );
const noticeOf = (id: string, kind = 'confirmed') =>
  inTenant(
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          conversationId: string;
          accountId: string;
          sendStatus: string;
        }>(sql`SELECT m.id::text, m.conversation_id::text AS "conversationId",
          c.channel_account_id::text AS "accountId", m.send_status AS "sendStatus"
        FROM messages m JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
        WHERE m.external_message_id::text = ${noticeKey(id, kind)}`)
      ).rows,
  );
const flagOf = (id: string) =>
  inTenant(
    async (tx) =>
      (
        await tx.execute<{ flag: boolean }>(
          sql`SELECT customer_not_notified AS flag FROM appointments WHERE id=${id}`,
        )
      ).rows[0]!.flag,
  );

beforeAll(async () => {
  f = await fixture();
  B1 = f.branch;
  B2 = f.other;
  await account(Z1, B1);
  await account(Z2, B1);
  await account(Z3, B2);
  await inTenant(async (tx) => {
    await tx.execute(sql`INSERT INTO channel_account_branches(tenant_id,channel_account_id,branch_id)
      VALUES (${f.tenant},${Z2},${B2})`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${B2},${f.actors.owner.userId}) ON CONFLICT DO NOTHING`);
  });
  // The seed the cases rely on: Z1 default of B1, Z3 default of B2, Z2 listed for both.
  const links = await inTenant(
    async (tx) =>
      (
        await tx.execute<{ account: string; branch: string; isDefault: boolean }>(sql`
        SELECT channel_account_id::text AS account, branch_id::text AS branch, is_default AS "isDefault"
        FROM channel_account_branches WHERE channel_account_id IN (${Z1},${Z2},${Z3})`)
      ).rows,
  );
  expect(links).toHaveLength(4);
  expect(links).toEqual(
    expect.arrayContaining([
      { account: Z1, branch: B1, isDefault: true },
      { account: Z2, branch: B1, isDefault: false },
      { account: Z2, branch: B2, isDefault: false },
      { account: Z3, branch: B2, isDefault: true },
    ]),
  );
});
afterAll(async () => {
  await f?.close();
});

it('step 1: the preferred conversation (the booking link) wins over a newer chat', async () => {
  const k = await customer();
  const preferred = await conv(Z2, k, { inbound: hours(5) });
  await conv(Z1, k, { inbound: hours(1) });
  const a = await appointment(k, B1, { link: await link(k, B1, preferred) });
  expect(await resolve(a.id)).toEqual({ conversationId: preferred });
});

it('step 1: a preferred conversation on an account not listed for B falls to step 2', async () => {
  const k = await customer();
  const onZ3 = await conv(Z3, k, { inbound: hours(1) });
  const onZ1 = await conv(Z1, k, { inbound: hours(5) });
  const a = await appointment(k, B1, { link: await link(k, B1, onZ3) });
  expect(await resolve(a.id)).toEqual({ conversationId: onZ1 });
});

it('step 2: the latest inbound conversation among the accounts listed for B', async () => {
  const k = await customer();
  await conv(Z1, k, { inbound: hours(5), last: hours(0.1) });
  const onZ2 = await conv(Z2, k, { inbound: hours(1), last: hours(1) });
  const a = await appointment(k, B1);
  expect(await resolve(a.id)).toEqual({ conversationId: onZ2 });
});

it('step 2: a conversation without inbound ranks last despite a newer last message', async () => {
  const k = await customer();
  await conv(Z1, k, { inbound: null, last: new Date() });
  const onZ2 = await conv(Z2, k, { inbound: hours(24), last: hours(24) });
  const a = await appointment(k, B1);
  expect(await resolve(a.id)).toEqual({ conversationId: onZ2 });
});

it('step 2: a newer chat on an account not listed for B is never picked', async () => {
  const k = await customer();
  const onZ3 = await conv(Z3, k, { inbound: new Date() });
  const a = await appointment(k, B1);
  expect(await resolve(a.id)).toEqual({ conversationId: null, reason: 'no_conversation' });
  expect((await conversationsOf(k)).map((c) => c.id)).toEqual([onZ3]);
});

it('a merged customer resolves to the conversation of the kept customer', async () => {
  const kept = await customer();
  const merged = await customer(kept);
  const onZ1 = await conv(Z1, kept, { inbound: hours(1) });
  const a = await appointment(merged, B1);
  expect(await resolve(a.id)).toEqual({ conversationId: onZ1 });
});

it("step 3: opens the thread on B's default account from its own zalo_uid identity", async () => {
  const k = await customer();
  const uid = await identity(Z3, k);
  const a = await appointment(k, B2);
  expect(await notify(a.id)).toBe('queued');
  const convs = await conversationsOf(k);
  expect(convs).toHaveLength(1);
  expect(convs[0]).toMatchObject({
    accountId: Z3,
    threadId: uid,
    branchId: created.get(Z3),
    status: 'waiting',
  });
  const [message] = await noticeOf(a.id);
  expect(message).toMatchObject({
    conversationId: convs[0]!.id,
    accountId: Z3,
    sendStatus: 'queued',
  });
  // The queued notice is the thread's last message (writeQueued -> applyConversation).
  expect(convs[0]!.lastMessageId).toBe(message!.id);
  expect(await flagOf(a.id)).toBe(false);
});

it('step 3: an identity on another account is not used (Q-07: no uid across accounts)', async () => {
  const k = await customer();
  await identity(Z1, k);
  const a = await appointment(k, B2);
  expect(await resolve(a.id)).toEqual({ conversationId: null, reason: 'no_conversation' });
  expect(await conversationsOf(k)).toEqual([]);
});

it('step 4: no conversation and no identity -> customer_not_notified, no message', async () => {
  const k = await customer();
  const a = await appointment(k, B1);
  expect(await notify(a.id)).toBe('not_notified');
  expect(await flagOf(a.id)).toBe(true);
  expect(await noticeOf(a.id)).toEqual([]);
  expect(await conversationsOf(k)).toEqual([]);
});

it('only a conversation on a removed account listed for B -> reminder channel_removed', async () => {
  const z4 = uuid();
  await account(z4, B1);
  const k = await customer();
  await conv(z4, k, { inbound: hours(1) });
  await inTenant((tx) =>
    tx.execute(sql`UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',
      removed_at=now() WHERE id=${z4}`),
  );
  const a = await appointment(k, B1);
  expect(await resolve(a.id)).toEqual({ conversationId: null, reason: 'channel_removed' });
  expect(
    await inTenant((tx) =>
      queueReminderNotice(tx, { appointmentId: a.id, kind: 'reminder_24h', reminderId: uuid() }),
    ),
  ).toEqual({ queued: false, reason: 'channel_removed' });
});

it('a disconnected active account still gets the notice on its own queue', async () => {
  await inTenant((tx) =>
    tx.execute(sql`UPDATE channel_accounts SET session_state='disconnected' WHERE id=${Z1}`),
  );
  const k = await customer();
  const onZ1 = await conv(Z1, k, { inbound: hours(1) });
  const a = await appointment(k, B1);
  expect(await notify(a.id)).toBe('queued');
  expect(await noticeOf(a.id)).toEqual([
    expect.objectContaining({ conversationId: onZ1, accountId: Z1, sendStatus: 'queued' }),
  ]);
});

it('another tenant does not see the appointment (RLS): undefined / not_found', async () => {
  const k = await customer();
  await conv(Z1, k, { inbound: hours(1) });
  const a = await appointment(k, B1);
  expect(await resolve(a.id, byLink, f.foreignTenant)).toBeUndefined();
  expect(await notify(a.id, f.foreignTenant)).toBe('not_found');
  expect(await noticeOf(a.id)).toEqual([]);
});

it('a replay is idempotent: one conversation created, the second call replayed', async () => {
  const k = await customer();
  const uid = await identity(Z3, k);
  const a = await appointment(k, B2);
  expect(await notify(a.id)).toBe('queued');
  expect(await notify(a.id)).toBe('replayed');
  const convs = await conversationsOf(k);
  expect(convs).toHaveLength(1);
  expect(convs[0]).toMatchObject({ accountId: Z3, threadId: uid });
  expect(await noticeOf(a.id)).toHaveLength(1);
});

it('a proposal links and notifies the conversation the resolver picks (preferred Z2)', async () => {
  const k = await customer();
  const preferred = await conv(Z2, k, { inbound: hours(5) });
  await conv(Z1, k, { inbound: hours(1) });
  const a = await appointment(k, B1, { link: await link(k, B1, preferred), status: 'pending' });
  const r = await f.call('owner', 'POST', `/appointments/${a.id}/propose`, {
    version: 1,
    startsAt: new Date(a.start.getTime() + 3600000).toISOString(),
  });
  expect(r.status, r.text).toBe(200);
  expect(json(r.text).proposalLink).toEqual(expect.any(String));
  const links = await inTenant(
    async (tx) =>
      (
        await tx.execute<{ conversationId: string; customerId: string; branchId: string }>(sql`
        SELECT conversation_id::text AS "conversationId", customer_id::text AS "customerId",
          branch_id::text AS "branchId"
        FROM booking_links WHERE appointment_id = ${a.id} AND purpose = 'proposal'`)
      ).rows,
  );
  expect(links).toEqual([{ conversationId: preferred, customerId: k, branchId: B1 }]);
  expect(await noticeOf(a.id, 'proposed')).toEqual([
    expect.objectContaining({ conversationId: preferred, accountId: Z2 }),
  ]);
});

// S12-02b: deferring to the phone-lookup job.
async function phone(cust: string) {
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx)
      VALUES (${uuid()},${f.tenant},${cust},'phone',${`+8490${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`},${randomBytes(32)})`),
  );
}
const defer = (id: string, tenant = f.tenant) =>
  withTenant(tenant, (tx) => resolveNoticeTarget(tx, id, byLink, { deferLookup: true }));
const lookupJobs = (id: string) =>
  inTenant(
    async (tx) =>
      (
        await tx.execute<{ payload: { jobId?: string; data: Record<string, unknown> } }>(
          sql`SELECT payload FROM outbox_events WHERE event_type='queue.job'
            AND payload->>'type'='appointment.notice_lookup' AND payload::text LIKE ${`%${id}%`}`,
        )
      ).rows,
  );

it('deferLookup: phone, no chat, no uid -> needs_lookup; without it no_conversation', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  expect(await defer(a.id)).toEqual({ conversationId: null, reason: 'needs_lookup' });
  expect(await resolve(a.id)).toEqual({ conversationId: null, reason: 'no_conversation' });
  expect(await conversationsOf(k)).toEqual([]);
});

it('deferLookup: no phone identity -> no_conversation; other tenant -> undefined', async () => {
  const k = await customer();
  const a = await appointment(k, B1);
  expect(await defer(a.id)).toEqual({ conversationId: null, reason: 'no_conversation' });
  expect(await defer(a.id, uuid())).toBeUndefined();
});

it('deferLookup: a uid only on another account (Z2) still needs the lookup (Q-07)', async () => {
  const k = await customer();
  await phone(k);
  await identity(Z2, k);
  const a = await appointment(k, B1);
  expect(await defer(a.id)).toEqual({ conversationId: null, reason: 'needs_lookup' });
});

it('deferLookup: a merged customer uses the phone of the kept customer', async () => {
  const kept = await customer();
  await phone(kept);
  const merged = await customer(kept);
  const a = await appointment(merged, B1);
  expect(await defer(a.id)).toEqual({ conversationId: null, reason: 'needs_lookup' });
});

it('confirmed notice with phone and no chat enqueues one lookup job, no message, flag untouched', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  expect(await notify(a.id)).toBe('pending_lookup');
  expect(await notify(a.id)).toBe('pending_lookup');
  expect(await noticeOf(a.id)).toEqual([]);
  expect(await flagOf(a.id)).toBe(false);
  const jobs = await lookupJobs(a.id);
  expect(new Set(jobs.map((j) => j.payload.jobId ?? JSON.stringify(j.payload))).size).toBe(1);
  expect(JSON.stringify(jobs[0]!.payload)).not.toMatch(/Notice target|uid-|\+84\d{7,}|\b09\d{8}\b/);
});

it('rejected notice carries the reason code into the job; unknown text is other', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  const b = await appointment(k, B1);
  await inTenant((tx) =>
    queueAppointmentNotice(tx, {
      appointmentId: a.id,
      kind: 'rejected',
      reason: 'khung giờ này đã kín lịch',
    }),
  );
  await inTenant((tx) =>
    queueAppointmentNotice(tx, { appointmentId: b.id, kind: 'rejected', reason: 'free text' }),
  );
  expect((await lookupJobs(a.id))[0]!.payload.data['reasonCode']).toBe('unavailable');
  expect((await lookupJobs(b.id))[0]!.payload.data['reasonCode']).toBe('other');
});

it('proposed without chat keeps the old behaviour (flag true, no job)', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  const r = await inTenant((tx) =>
    queueAppointmentNotice(tx, { appointmentId: a.id, kind: 'proposed', link: 'https://x.test/p' }),
  );
  expect(r).toBe('not_notified');
  expect(await lookupJobs(a.id)).toEqual([]);
});

it('reminder with phone and no chat reports pending_lookup and enqueues a job', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  const reminderId = uuid();
  expect(
    await inTenant((tx) =>
      queueReminderNotice(tx, { appointmentId: a.id, kind: 'reminder_24h', reminderId }),
    ),
  ).toEqual({ queued: false, reason: 'pending_lookup' });
  expect((await lookupJobs(a.id)).length).toBeGreaterThan(0);
});

/** Runs `change` then the deferred resolve inside one transaction and rolls everything back. */
async function resolveAfter(id: string, change: ReturnType<typeof sql>) {
  const rollback = new Error('rollback');
  let out: Awaited<ReturnType<typeof resolveNoticeTarget>>;
  await inTenant(async (tx) => {
    await tx.execute(change);
    out = await resolveNoticeTarget(tx, id, byLink, { deferLookup: true });
    throw rollback;
  }).catch((e: unknown) => {
    if (e !== rollback) throw e;
  });
  return out!;
}

it('deferLookup: default account removed or not default -> no lookup', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  expect(await defer(a.id)).toEqual({ conversationId: null, reason: 'needs_lookup' });
  expect(
    await resolveAfter(
      a.id,
      sql`UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',removed_at=now() WHERE id=${Z1}`,
    ),
  ).toEqual({ conversationId: null, reason: 'no_conversation' });
  expect(
    await resolveAfter(
      a.id,
      sql`UPDATE channel_account_branches SET is_default=false WHERE channel_account_id=${Z1} AND branch_id=${B1}`,
    ),
  ).toEqual({ conversationId: null, reason: 'no_conversation' });
});

it('deferLookup: a uid on the default account owned by another customer -> no lookup', async () => {
  const k = await customer();
  await phone(k);
  const uid = await identity(Z1, k);
  const owner = await customer();
  await inTenant((tx) =>
    tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,
        customer_id,status,status_at,last_message_at)
      VALUES (${uuid()},${f.tenant},${Z1},${B1},'user',${uid},${owner},'new',now(),now())`),
  );
  const a = await appointment(k, B1);
  expect(await defer(a.id)).toEqual({ conversationId: null, reason: 'no_conversation' });
  expect(await notify(a.id)).toBe('not_notified');
  expect(await flagOf(a.id)).toBe(true);
  expect(await lookupJobs(a.id)).toEqual([]);
});

it('a customer without a phone is not notified: flag true, no job', async () => {
  const k = await customer();
  const a = await appointment(k, B1);
  expect(await notify(a.id)).toBe('not_notified');
  expect(await flagOf(a.id)).toBe(true);
  expect(await lookupJobs(a.id)).toEqual([]);
});

const stubLookup = (status: 'found' | 'not_found') => async (i: Record<string, unknown>) =>
  ({
    ...i,
    status,
    ...(status === 'found' ? { uid: `uid-${uuid()}`, globalId: null } : {}),
  }) as PhoneLookupResult;
const runLookup = (id: string, status: 'found' | 'not_found') =>
  processNoticeLookup(
    inTenant,
    stubLookup(status) as never,
    { appointmentId: id, kind: 'confirmed', reminderId: null, reasonCode: null },
    { tenantId: f.tenant, attempt: 1 },
  );

it('after the job finds the customer the notice is queued with the same key, flag false', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  expect(await notify(a.id)).toBe('pending_lookup');
  expect(await runLookup(a.id, 'found')).toBe('done');
  expect(await noticeOf(a.id)).toEqual([
    expect.objectContaining({ accountId: Z1, sendStatus: 'queued' }),
  ]);
  expect(await flagOf(a.id)).toBe(false);
  expect(await notify(a.id)).toBe('replayed');
  expect(await lookupJobs(a.id)).toHaveLength(1);
});

it('after the job finds nothing the flag is true and no message exists', async () => {
  const k = await customer();
  await phone(k);
  const a = await appointment(k, B1);
  expect(await notify(a.id)).toBe('pending_lookup');
  expect(await runLookup(a.id, 'not_found')).toBe('not_notified');
  expect(await noticeOf(a.id)).toEqual([]);
  expect(await flagOf(a.id)).toBe(true);
});
