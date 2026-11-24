// S6-06b (Q-51 1a; invariants 1, 4, 7): the customer.opt_out_detect runner re-reads the message
// under the job tenant's RLS, re-checks it and records the opt-out once through applyOptOutChange.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { JobContext, JobHandler } from '../../src/platform/queue/index.js';
import { OPT_OUT_DETECT_HANDLERS } from '../../src/modules/customer/opt-out-detect.job.js';
import { fixture, withTenant, sql, uuid } from '../booking/appointments-write.fixture.js';

const ctl = vi.hoisted(() => ({ fail: false }));
vi.mock('../../src/modules/customer/opt-out-write.repository.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../src/modules/customer/opt-out-write.repository.js')>();
  return {
    ...real,
    applyOptOutChange: (...args: Parameters<typeof real.applyOptOutChange>) =>
      ctl.fail ? Promise.reject(new Error('FORCED_FAILURE')) : real.applyOptOutChange(...args),
  };
});

let f: Awaited<ReturnType<typeof fixture>>;
let account: string;
beforeAll(async () => {
  f = await fixture();
  account = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`),
  );
});
afterAll(async () => {
  ctl.fail = false;
  await f?.close();
});

const handler = OPT_OUT_DETECT_HANDLERS['customer.opt_out_detect']![1] as JobHandler;

async function thread(threadType: 'user' | 'group' = 'user') {
  const customer = uuid(),
    conversation = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source)
      VALUES (${customer},${f.tenant},${f.branch},'manual')`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${conversation},${f.tenant},${account},${f.branch},${threadType},${uuid()},
              ${threadType === 'user' ? customer : null},'new',now(),now())`);
  });
  return { customer, conversation };
}
type Msg = { messageId: string; conversationId: string; sentAt: string };
async function message(
  conversation: string,
  text: string,
  opts: { origin?: string; direction?: string; recalled?: boolean } = {},
): Promise<Msg> {
  const id = uuid();
  const sentAt = new Date().toISOString();
  const staff = opts.origin === 'staff';
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
        direction, origin, msg_type, content_kind, text, zalo_msg_id, received_at, recalled_at,
        external_message_id, sent_by_user_id, send_status)
      VALUES (${id}, ${f.tenant}, ${sentAt}::timestamptz, ${conversation}, ${account},
        ${opts.direction ?? 'inbound'}, ${opts.origin ?? 'customer'}, 'webchat', 'text', ${text},
        ${`z-${uuid()}`}, now(), ${opts.recalled ? new Date().toISOString() : null}::timestamptz,
        ${staff ? uuid() : null}::uuid, ${staff ? f.actors.owner.userId : null}::uuid,
        ${staff ? 'sent' : null})`),
  );
  return { messageId: id, conversationId: conversation, sentAt };
}
const ctx = (tenantId = f.tenant): JobContext => ({ tenantId, jobId: uuid() });
const run = (data: Msg, tenantId = f.tenant) =>
  withTenant(tenantId, (tx) => handler.handle(tx, data, ctx(tenantId)));

async function state(customer: string) {
  return withTenant(f.tenant, async (tx) => {
    const rows = async (q: ReturnType<typeof sql>) => (await tx.execute(q)).rows;
    return {
      optOut: await rows(
        sql`SELECT status, source FROM opt_outs WHERE customer_id=${customer}::uuid`,
      ),
      events: await rows(
        sql`SELECT reason_code, source_message_id::text AS "sourceMessageId" FROM opt_out_events WHERE customer_id=${customer}::uuid`,
      ),
      audit: await rows(
        sql`SELECT to_jsonb(a) AS "auditRow", actor_kind FROM audit_logs a WHERE action='customer.opt_out_changed' AND object_id=${customer}::uuid`,
      ),
      outbox: await rows(
        sql`SELECT payload FROM outbox_events WHERE event_type='customer.opted_out' AND payload->>'customerId'=${customer}`,
      ),
    };
  });
}
const nothing = { optOut: [], events: [], audit: [], outbox: [] };

it('records one keyword opt-out for a 1-1 customer, ids only', async () => {
  const t = await thread();
  const m = await message(t.conversation, 'Dừng');
  await run(m);
  const s = await state(t.customer);
  expect(s.optOut).toEqual([{ status: 'opted_out', source: 'customer_keyword' }]);
  expect(s.events).toEqual([{ reason_code: 'keyword', sourceMessageId: m.messageId }]);
  expect(s.audit).toHaveLength(1);
  expect(s.audit[0]!.actor_kind).toBe('system');
  expect(s.outbox).toHaveLength(1);
  const written = JSON.stringify([s.audit, s.outbox]);
  for (const leak of ['Dừng', 'dung', 'Dung']) expect(written).not.toContain(leak);
});

it('adds nothing on a second run or on another keyword once opted out', async () => {
  const t = await thread();
  const m = await message(t.conversation, 'stop');
  await run(m);
  await run(m);
  await run(await message(t.conversation, 'dung gui'));
  const s = await state(t.customer);
  expect(s.events).toHaveLength(1);
  expect(s.audit).toHaveLength(1);
  expect(s.outbox).toHaveLength(1);
});

it('writes nothing for a group thread', async () => {
  const t = await thread('group');
  await run(await message(t.conversation, 'stop'));
  expect(await state(t.customer)).toEqual(nothing);
});

it.each([
  ['a recalled message', { recalled: true }, 'stop'],
  ['the spa phone (other_device)', { origin: 'other_device', direction: 'outbound' }, 'dừng'],
  ['a staff reply', { origin: 'staff', direction: 'outbound' }, 'stop'],
  ['a non-keyword', {}, 'dừng lại nhé'],
] as const)('writes nothing for %s', async (_label, opts, text) => {
  const t = await thread();
  await run(await message(t.conversation, text, opts));
  expect(await state(t.customer)).toEqual(nothing);
});

it('ends quietly for a message that does not exist', async () => {
  const t = await thread();
  await expect(
    run({ messageId: uuid(), conversationId: t.conversation, sentAt: new Date().toISOString() }),
  ).resolves.toBeUndefined();
  expect(await state(t.customer)).toEqual(nothing);
});

it('never writes across tenants: another tenant cannot see the message', async () => {
  const t = await thread();
  const m = await message(t.conversation, 'stop');
  await expect(run(m, f.foreignTenant)).resolves.toBeUndefined();
  expect(await state(t.customer)).toEqual(nothing);
  const foreign = await withTenant(f.foreignTenant, async (tx) => ({
    events: (await tx.execute(sql`SELECT 1 FROM opt_out_events`)).rows,
    optOuts: (await tx.execute(sql`SELECT 1 FROM opt_outs`)).rows,
  }));
  expect(foreign).toEqual({ events: [], optOuts: [] });
});

it('a failing writer throws for retry and leaves the message stored', async () => {
  const t = await thread();
  const m = await message(t.conversation, 'STOP');
  ctl.fail = true;
  try {
    await expect(run(m)).rejects.toThrow('FORCED_FAILURE');
  } finally {
    ctl.fail = false;
  }
  const stored = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT id::text FROM messages WHERE id=${m.messageId}::uuid AND conversation_id=${t.conversation}::uuid`,
        )
      ).rows,
  );
  expect(stored).toEqual([{ id: m.messageId }]);
  expect(await state(t.customer)).toEqual(nothing);
  await run(m);
  expect((await state(t.customer)).events).toHaveLength(1);
});
