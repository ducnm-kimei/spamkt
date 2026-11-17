import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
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
    for (const [id, customer, type] of [
      [conversation, f.customer, 'user'],
      [outside, f.unassigned, 'user'],
      [group, null, 'group'],
    ] as const)
      await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
        VALUES (${id},${f.tenant},${account},${f.branch},${type},${id},${customer},'new',now(),now())`);
  });
  await enabled(true);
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
