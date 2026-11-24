// S6-06d (Q-51 2a; invariants 1, 4, 5): opt-out is per customer across the whole tenant. A "dừng"
// sent to branch A's Zalo account also blocks campaigns that branch B's account would send.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { JobHandler } from '../../src/platform/queue/index.js';
import { OPT_OUT_DETECT_HANDLERS } from '../../src/modules/customer/opt-out-detect.job.js';
import {
  isCustomerOptedOut,
  optedOutCustomerIds,
} from '../../src/modules/customer/opt-out.repository.js';
import { fixture, withTenant, sql, uuid } from '../booking/appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const accountA = uuid(),
  accountB = uuid(),
  customer = uuid(),
  other = uuid(),
  conversationA = uuid(),
  conversationB = uuid();

beforeAll(async () => {
  f = await fixture();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${accountA},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId}),
             (${accountB},${f.tenant},${f.other},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source)
      VALUES (${customer},${f.tenant},${f.branch},'manual'),(${other},${f.tenant},${f.other},'manual')`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${conversationA},${f.tenant},${accountA},${f.branch},'user',${uuid()},${customer},'new',now(),now()),
             (${conversationB},${f.tenant},${accountB},${f.other},'user',${uuid()},${customer},'new',now(),now())`);
  });
});
afterAll(async () => {
  await f?.close();
});

const handler = OPT_OUT_DETECT_HANDLERS['customer.opt_out_detect']![1] as JobHandler;

it('"dừng" to account A opts the customer out for account B too', async () => {
  const messageId = uuid();
  const sentAt = new Date().toISOString();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
        direction, origin, msg_type, content_kind, text, zalo_msg_id, received_at)
      VALUES (${messageId}, ${f.tenant}, ${sentAt}::timestamptz, ${conversationA}, ${accountA},
        'inbound', 'customer', 'webchat', 'text', 'Dừng', ${`z-${uuid()}`}, now())`),
  );
  await withTenant(f.tenant, (tx) =>
    handler.handle(
      tx,
      { messageId, conversationId: conversationA, sentAt },
      { tenantId: f.tenant, jobId: uuid() },
    ),
  );

  // Recipient as seen from branch B's account: the customer behind B's conversation.
  const result = await withTenant(f.tenant, async (tx) => {
    const { rows } = await tx.execute<{ customerId: string }>(
      sql`SELECT customer_id::text AS "customerId" FROM conversations
        WHERE id=${conversationB}::uuid AND channel_account_id=${accountB}::uuid`,
    );
    const recipient = rows[0]!.customerId;
    return {
      recipient,
      batch: [...(await optedOutCustomerIds(tx, [recipient, other]))],
      single: await isCustomerOptedOut(tx, recipient),
      otherSingle: await isCustomerOptedOut(tx, other),
    };
  });
  expect(result).toEqual({
    recipient: customer,
    batch: [customer],
    single: true,
    otherSingle: false,
  });

  // Another tenant never sees it.
  const foreign = await withTenant(f.foreignTenant, async (tx) => [
    ...(await optedOutCustomerIds(tx, [customer])),
  ]);
  expect(foreign).toEqual([]);
});
