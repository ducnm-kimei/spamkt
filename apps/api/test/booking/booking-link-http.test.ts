import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  bookingLinkBranchesResponseSchema,
  bookingLinkResponseSchema,
  JOB_EVENT_TYPE,
  jobEnvelopeSchema,
  queueOfJob,
} from '@spamkt/shared';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { createLink } from '../../src/modules/booking/booking-link.repository.js';
import { sqlStateOf } from '../../src/platform/db/index.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
let account: string;
let conversation: string;
let outside: string;
let group: string;
// ADR 0003 M10: account Z serves branches B (its own, the manager's) and A; C is not on its list.
let shared: string;
let sharedConversation: string;
let unlisted: string;
const call = (actor: Parameters<typeof f.call>[0] = 'owner', target = conversation, key = uuid()) =>
  f.call(actor, 'POST', `/conversations/${target}/booking-link`, { externalMessageId: key });
const enabled = (value: boolean) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(sql`
    UPDATE tenants SET settings=jsonb_set(settings,'{booking}',${JSON.stringify({ publicEnabled: value })}::jsonb)
    WHERE id=${f.tenant}`),
  );
const state = () =>
  withTenant(f.tenant, async (tx) => ({
    links: (await tx.execute(sql`SELECT * FROM booking_links ORDER BY created_at,id`)).rows,
    messages: (await tx.execute(sql`SELECT id FROM messages ORDER BY id`)).rows,
    events: (await tx.execute(sql`SELECT event_type,payload FROM outbox_events ORDER BY id`)).rows,
    audits: (
      await tx.execute(sql`SELECT action,object_id,"after" FROM audit_logs
        WHERE action='booking_link.created' ORDER BY id`)
    ).rows,
  }));
beforeAll(async () => {
  f = await fixture();
  account = uuid();
  conversation = uuid();
  outside = uuid();
  group = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state='connected' WHERE id=${account}`,
    );
    for (const [id, customer, type] of [
      [conversation, f.customer, 'user'],
      [outside, f.unassigned, 'user'],
      [group, null, 'group'],
    ] as const)
      await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
        VALUES (${id},${f.tenant},${account},${f.branch},${type},${id},${customer},'new',now(),now())`);
  });
  await enabled(true);
  shared = uuid();
  sharedConversation = uuid();
  unlisted = uuid();
  const sharedCustomer = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branches(id,tenant_id,name) VALUES (${unlisted},${f.tenant},'C')`,
    );
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${shared},${f.tenant},${f.other},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`UPDATE channel_accounts SET session_state='connected' WHERE id=${shared}`);
    await tx.execute(sql`INSERT INTO channel_account_branches(tenant_id,channel_account_id,branch_id)
      VALUES (${f.tenant},${shared},${f.branch})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${sharedCustomer},${f.tenant},'manual','Private shared')`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${sharedConversation},${f.tenant},${shared},${f.other},'user',${sharedConversation},${sharedCustomer},'new',now(),now())`);
  });
});
afterAll(async () => {
  await f?.close();
});
it('locks the customer before inserting a booking link', async () => {
  const before = await state();
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // Start both transactions from the test context: nested withTenant calls reject with TX_NESTED.
  const holder = withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`SELECT id FROM customers WHERE id=${f.customer} FOR NO KEY UPDATE`);
    locked.resolve();
    await release.promise;
  });
  void holder.catch(locked.reject);
  try {
    await locked.promise;
    const error = await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout='250ms'`);
      return createLink(tx, f.tenant, f.actors.owner.userId, {
        customerId: f.customer,
        branchId: f.branch,
        id: conversation,
      });
    }).catch((caught: unknown) => caught);
    // Include the real error and its cause in assertion failures, rather than discarding them.
    expect(error).toMatchObject({
      query: expect.stringMatching(/^SELECT id FROM customers WHERE id=.* FOR NO KEY UPDATE$/),
      cause: { code: '55P03' },
    });
    expect(sqlStateOf(error)).toBe('55P03');
  } finally {
    release.resolve();
    await holder;
  }
  expect(await state()).toEqual(before);
});
it('enforces functional permissions, customer scope and tenant isolation', async () => {
  for (const [actor, target, status] of [
    ['staff', conversation, 403],
    ['createOnly', conversation, 403],
    ['sale', outside, 404],
    ['foreign', conversation, 404],
    ['manager', conversation, 404],
    ['owner', 'invalid', 404],
    ['owner', uuid(), 404],
    ['owner', conversation, 201],
    ['sale', conversation, 201],
  ] as const)
    expect((await call(actor, target)).status).toBe(status);
});
it('rejects disabled booking and group threads without writes', async () => {
  const before = await state();
  await enabled(false);
  try {
    const r = await call();
    expect(r.status).toBe(409);
    expect(json(r.text).code).toBe('BOOKING_DISABLED');
    expect(await state()).toEqual(before);
  } finally {
    await enabled(true);
  }
  const r = await call('owner', group);
  expect(r.status, r.text).toBe(422);
  expect(json(r.text).code).toBe('BOOKING_LINK_NOT_ALLOWED');
  expect(await state()).toEqual(before);
});
it('denies missing customer.view before looking up any conversation', async () => {
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`
    INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
    SELECT ${f.tenant},role_id,'chat.send','all' FROM user_branch_roles
    WHERE user_id=${f.actors.createOnly.userId}`),
  );
  try {
    for (const target of [conversation, group, uuid()]) {
      const reply = await call('createOnly', target);
      expect(reply.status, reply.text).toBe(403);
      expect(json(reply.text).code).toBe('PERMISSION_DENIED');
    }
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`
      DELETE FROM role_permissions WHERE permission_key='chat.send' AND role_id IN
      (SELECT role_id FROM user_branch_roles WHERE user_id=${f.actors.createOnly.userId})`),
    );
  }
});
it('replays an existing link after public booking is disabled without another message', async () => {
  const key = uuid();
  const created = await call('owner', conversation, key);
  expect(created.status, created.text).toBe(201);
  const body = bookingLinkResponseSchema.parse(json(created.text));
  const before = await state();
  await enabled(false);
  try {
    const reply = await call('owner', conversation, key);
    expect(reply.status, reply.text).toBe(200);
    expect(bookingLinkResponseSchema.parse(json(reply.text))).toEqual({ ...body, replayed: true });
    expect(await state()).toEqual(before);
  } finally {
    await enabled(true);
  }
});
it('queues one manual job and replays the same link and message, including concurrent requests', async () => {
  const key = uuid();
  const replies = await Promise.all([
    call('owner', conversation, key),
    call('owner', conversation, key),
  ]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 201]);
  const [a, b] = replies.map((r) => bookingLinkResponseSchema.parse(json(r.text)));
  expect(a!.link).toEqual(b!.link);
  expect(a!.message).toEqual(b!.message);
  expect([a!.replayed, b!.replayed].sort()).toEqual([false, true]);
  const before = await state();
  const replay = await call('owner', conversation, key);
  expect(bookingLinkResponseSchema.parse(json(replay.text))).toEqual({ ...a!, replayed: true });
  expect((await call('sale', conversation, key)).status).toBe(404);
  expect((await call('owner', outside, key)).status).toBe(404);
  expect(await state()).toEqual(before);
  expect(a!.message.sendStatus).toBe('queued');
  const jobs = before.events.filter(
    (e) => JSON.stringify(e.payload).includes(a!.message.id) && e.event_type === JOB_EVENT_TYPE,
  );
  expect(jobs).toHaveLength(1);
  expect(queueOfJob(jobEnvelopeSchema.parse(jobs[0]!.payload))).toBe(`send-${account}`);
  expect(JSON.stringify(jobs)).toContain('manual');
});
it('keeps three live booking links, preserves proposals, stores byte digests and audits only ids', async () => {
  const created = await f.call('owner', 'POST', '/appointments', f.body);
  expect(created.status, created.text).toBe(200);
  const proposal = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE booking_links SET revoked_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE purpose='booking' AND revoked_at IS NULL`);
    await tx.execute(sql`INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,purpose,appointment_id,token_digest,expires_at,created_by)
      VALUES (${proposal},${f.tenant},${f.customer},${f.branch},${conversation},'proposal',${json(created.text).id},${randomBytes(32)},now()+interval '1 day',${f.actors.owner.userId})`);
  });
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = await call();
    expect(r.status, r.text).toBe(201);
    const body = bookingLinkResponseSchema.parse(json(r.text));
    ids.push(body.link.id);
    const token = body.message.text!.match(/\/dat-lich\/([A-Za-z0-9_-]{43})$/)![1]!;
    const s = await state();
    const link = s.links.find((l) => l.id === body.link.id)!;
    expect(link.token_digest).toEqual(
      createHash('sha256').update(Buffer.from(token, 'base64url')).digest(),
    );
    expect(
      new Date(link.expires_at as Date).getTime() - new Date(link.created_at as Date).getTime(),
    ).toBe(7 * 86400000);
    expect(new Date(link.expires_at as Date).toISOString()).toBe(body.link.expiresAt);
    expect(JSON.stringify(s.audits) + JSON.stringify(s.events) + f.logs.join('')).not.toContain(
      token,
    );
    expect(body.message.text).not.toContain('Private customer');
  }
  const s = await state();
  expect(s.links.find((l) => l.id === ids[0])!.revoked_at).not.toBeNull();
  expect(s.links.filter((l) => l.purpose === 'booking' && l.revoked_at === null)).toHaveLength(3);
  expect(s.links.find((l) => l.id === proposal)!.revoked_at).toBeNull();
  expect(s.audits.find((a) => a.object_id === ids[3])!.after).toEqual({
    conversationId: conversation,
    branchId: f.branch,
    revokedLinkIds: [ids[0]],
  });
});
it('rolls back the link, revocations, message and job if audit fails', async () => {
  const before = await state();
  const spy = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('INJECTED'));
  try {
    expect((await call()).status).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(await state()).toEqual(before);
});
it('409 CHANNEL_ACCOUNT_DISCONNECTED without writes when the session needs a new QR', async () => {
  const set = (value: string) =>
    withTenant(f.tenant, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET session_state=${value} WHERE id=
        (SELECT channel_account_id FROM conversations WHERE id=${conversation})`),
    );
  await set('taken_over');
  try {
    const before = await state();
    const r = await call('owner', conversation);
    expect(r.status, r.text).toBe(409);
    expect(r.text).toContain('CHANNEL_ACCOUNT_DISCONNECTED');
    expect(await state()).toEqual(before);
  } finally {
    await set('connected');
  }
});

it('rejects unknown body fields without writes', async () => {
  const before = await state();
  const r = await f.call('owner', 'POST', `/conversations/${conversation}/booking-link`, {
    externalMessageId: uuid(),
    customerId: f.customer,
  });
  expect(r.status).toBe(400);
  expect(await state()).toEqual(before);
});
it('self-assigns the first sender through the manual send path', async () => {
  const r = await call('owner', outside);
  expect(r.status, r.text).toBe(201);
  const assignees = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT user_id,kind FROM customer_assignees WHERE customer_id=${f.unassigned}`,
        )
      ).rows,
  );
  expect(assignees).toContainEqual({ user_id: f.actors.owner.userId, kind: 'sale' });
});

const branchesOf = (actor: Parameters<typeof f.call>[0], target = sharedConversation) =>
  f.call(actor, 'GET', `/conversations/${target}/booking-link/branches`, undefined);
const post = (
  actor: Parameters<typeof f.call>[0],
  branchId?: string,
  key = uuid(),
  target = sharedConversation,
) =>
  f.call(actor, 'POST', `/conversations/${target}/booking-link`, {
    externalMessageId: key,
    ...(branchId === undefined ? {} : { branchId }),
  });
const names = async (actor: Parameters<typeof f.call>[0]) => {
  const r = await branchesOf(actor);
  expect(r.status, r.text).toBe(200);
  return bookingLinkBranchesResponseSchema.parse(json(r.text)).branches.map((b) => b.name);
};
it('lists the choosable branches of a shared account within scope', async () => {
  expect((await branchesOf('staff')).status).toBe(403);
  expect((await branchesOf('foreign')).status).toBe(404);
  // The manager of B does not reach the single-branch account of A.
  expect((await branchesOf('manager', conversation)).status).toBe(404);
  expect((await branchesOf('owner', 'invalid')).status).toBe(404);
  expect((await branchesOf('owner', uuid())).status).toBe(404);
  const r = await branchesOf('owner');
  expect(r.headers['cache-control']).toBe('no-store');
  expect(bookingLinkBranchesResponseSchema.parse(json(r.text))).toEqual({
    branches: [
      { id: f.branch, name: 'A' },
      { id: f.other, name: 'B' },
    ],
  });
  expect(await names('manager')).toEqual(['B']);
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE branches SET status='archived',archived_at=clock_timestamp() WHERE id=${f.branch}`,
    ),
  );
  try {
    expect(await names('owner')).toEqual(['B']);
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`UPDATE branches SET status='active',archived_at=NULL WHERE id=${f.branch}`),
    );
  }
});
it('requires a branch choice when several branches are choosable, without writes', async () => {
  const before = await state();
  const r = await post('owner');
  expect(r.status, r.text).toBe(422);
  expect(json(r.text).code).toBe('BOOKING_LINK_BRANCH_REQUIRED');
  expect(await state()).toEqual(before);
});
it('creates the link for the chosen branch and names it in the message', async () => {
  const r = await post('owner', f.branch);
  expect(r.status, r.text).toBe(201);
  const body = bookingLinkResponseSchema.parse(json(r.text));
  expect(body.message.text).toMatch(/^A gửi Quý khách link đặt lịch/);
  const s = await state();
  expect(s.links.find((l) => l.id === body.link.id)).toMatchObject({
    branch_id: f.branch,
    conversation_id: sharedConversation,
  });
  expect(s.audits.find((a) => a.object_id === body.link.id)!.after).toMatchObject({
    conversationId: sharedConversation,
    branchId: f.branch,
  });
});
it('picks the single choosable branch and refuses branches outside the choice', async () => {
  const r = await post('manager');
  expect(r.status, r.text).toBe(201);
  const body = bookingLinkResponseSchema.parse(json(r.text));
  expect(body.message.text).toMatch(/^B gửi Quý khách link đặt lịch/);
  expect((await state()).links.find((l) => l.id === body.link.id)!.branch_id).toBe(f.other);
  const before = await state();
  expect((await post('manager', f.branch)).status).toBe(404);
  expect((await post('owner', unlisted)).status).toBe(404);
  expect((await post('owner', uuid())).status).toBe(404);
  expect(await state()).toEqual(before);
});
it('refuses a branch removed from the account list', async () => {
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`DELETE FROM channel_account_branches
      WHERE channel_account_id=${shared} AND branch_id=${f.branch}`),
  );
  try {
    const before = await state();
    expect((await post('owner', f.branch)).status).toBe(404);
    expect(await state()).toEqual(before);
    expect(await names('owner')).toEqual(['B']);
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`INSERT INTO channel_account_branches(tenant_id,channel_account_id,branch_id)
        VALUES (${f.tenant},${shared},${f.branch})`),
    );
  }
});
it('replays the first link whichever branch a retry names', async () => {
  const key = uuid();
  const created = await post('owner', f.other, key);
  expect(created.status, created.text).toBe(201);
  const first = bookingLinkResponseSchema.parse(json(created.text));
  const before = await state();
  for (const branchId of [f.branch, undefined, f.other]) {
    const r = await post('owner', branchId, key);
    expect(r.status, r.text).toBe(200);
    expect(bookingLinkResponseSchema.parse(json(r.text))).toEqual({ ...first, replayed: true });
  }
  expect(await state()).toEqual(before);
});
it('treats an uppercase branch id as lowercase', async () => {
  const r = await post('owner', f.other.toUpperCase());
  expect(r.status, r.text).toBe(201);
  const body = bookingLinkResponseSchema.parse(json(r.text));
  const s = await state();
  expect(s.links.find((l) => l.id === body.link.id)!.branch_id).toBe(f.other);
  expect(s.audits.find((a) => a.object_id === body.link.id)!.after).toMatchObject({
    branchId: f.other,
  });
});
// S15-06b, ADR 0003 M6/M7: a customer without any appointment at B whose 1-1 conversation
// is on an account listed for B: the manager of B (customer.view
// `all`, appointment.create `branch` B) sends a link for B.
it('M7: the manager of B sends a link on a conversation of an account listed for B', async () => {
  const customer = uuid();
  const target = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customer},${f.tenant},'zalo','Private newcomer')`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${target},${f.tenant},${shared},${f.other},'user',${target},${customer},'new',now(),now())`);
  });
  const r = await post('manager', f.other, uuid(), target);
  expect(r.status, r.text).toBe(201);
  const body = bookingLinkResponseSchema.parse(json(r.text));
  expect((await state()).links.find((l) => l.id === body.link.id)).toMatchObject({
    branch_id: f.other,
    customer_id: customer,
    conversation_id: target,
  });
});
