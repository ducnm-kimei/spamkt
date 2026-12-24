// S2-19a: the chat permission world. The S1-22 world (two provisioned tenants, one user per system
// role, a multi-branch user, a custom-role user) plus a Sale of Q.1 (default Sale role: chat.queue
// `branch`), a Sale without chat.queue (custom role chat.view + chat.send `assigned`), a view-only user (S3-20a: custom role with only chat.view `branch` at Q.1), one Zalo
// account per branch (Q.1, Q.3 of tenant A; Q.1 of tenant B) and fixed conversations whose
// assignees are known before any request (BuiltConv: the model never reads the database back).
// Every conversation has one inbound text and one failed `temporary` staff message (the retry
// target). Explicit SQL as spa_app in withTenant; customer_assignees (no INSERT grant for spa_app
// in S2) as the schema owner through asOwnerTenant, exactly as chat-fanout.test.ts. Fixture text
// is fixed filler, never logged nor written to a ledger.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from './bare-tenant-fixture.js';
import {
  type BuiltConv,
  type ChatActor,
  chatActorOf,
  type ChatLoc,
  type DocMatrix,
  type TenantKey,
} from './chat-access.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  buildWorld,
  CUSTOM_GRANTS,
  SYSTEM_COLUMNS,
  type TenantWorld,
  type World,
} from './permission-world.js';

/** Grants of the custom role of `saleNoQueue`. */
export const SALE_NO_QUEUE_GRANTS = { 'chat.view': 'assigned', 'chat.send': 'assigned' } as const;

/** Grants of the custom role of `viewOnly` (S3-20a): chat.view `branch` and nothing else. */
export const VIEW_ONLY_GRANTS = { 'chat.view': 'branch' } as const;

export interface ChatActorRef extends ChatActor {
  readonly userId: string;
}

export interface ChatFixture extends BuiltConv {
  readonly id: string;
  readonly customerId: string | null;
  readonly accountId: string;
  readonly inboundId: string;
  /** A failed `temporary` staff message (retryable). */
  readonly outboundId: string;
  /** Assignee rows as built: user ids with their kind. */
  readonly assignees: readonly { readonly userId: string; readonly kind: 'sale' | 'technician' }[];
}

export interface ChatWorld {
  readonly world: World;
  readonly a: TenantWorld;
  readonly b: TenantWorld;
  readonly actors: readonly ChatActorRef[];
  readonly accounts: {
    readonly a: Readonly<Record<ChatLoc, string>>;
    readonly b: Readonly<Record<'q1', string>>;
  };
  /** Fixed conversations (tenant A, then `b-q1`). */
  readonly convs: readonly ChatFixture[];
  /** Copies made by freshCopy (routes with side effects), in creation order. */
  readonly copies: ChatFixture[];
  /** A staff member of each tenant who sends the failed staff messages. */
  readonly senders: Readonly<Record<TenantKey, string>>;
}

const tenantOf = (cw: Pick<ChatWorld, 'a' | 'b'>, key: TenantKey) => (key === 'a' ? cw.a : cw.b);

async function account(t: TenantWorld, branchId: string, createdBy: string): Promise<string> {
  const made = await withTenant(t.tenantId, (tx) =>
    createChannelAccount(
      tx,
      { tenantId: t.tenantId, branchId, kind: 'zalo_personal', createdBy },
      10,
    ),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${made.id}`),
  );
  return made.id;
}

interface Spec {
  readonly key: string;
  readonly tenant: TenantKey;
  readonly loc: ChatLoc;
  readonly thread: 'user' | 'group';
  /** Actor key (or label) of the `sale` assignee, and its user id. */
  readonly sale: { readonly label: string; readonly userId: string } | null;
  readonly others: readonly { readonly label: string; readonly userId: string }[];
}

async function build(
  t: TenantWorld,
  accountId: string,
  branchId: string,
  sender: string,
  spec: Spec,
): Promise<ChatFixture> {
  const [id, inboundId, outboundId] = [uuidv7(), uuidv7(), uuidv7()];
  const customerId = spec.thread === 'group' ? null : uuidv7();
  await withTenant(t.tenantId, async (tx) => {
    if (customerId !== null) {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customerId}, ${t.tenantId}, 'zalo')`);
    }
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${t.tenantId}, ${branchId}, ${accountId}, ${customerId}, ${spec.thread},
        ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
        received_at)
      VALUES (${inboundId}, ${t.tenantId}, now(), ${id}, ${accountId}, 'inbound', 'customer',
        'webchat', 'text', 'tin vao thu', ${`z-${uuidv7()}`}, now())`);
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
        send_status, send_error, sent_by_user_id, received_at)
      VALUES (${outboundId}, ${t.tenantId}, now(), ${id}, ${accountId}, 'outbound', 'staff',
        'webchat', 'text', 'goi lai sau', ${uuidv7()}, 'failed', 'temporary', ${sender}, now())`);
  });
  const assignees = [
    ...(spec.sale === null ? [] : [{ userId: spec.sale.userId, kind: 'sale' as const }]),
    ...spec.others.map((o) => ({ userId: o.userId, kind: 'technician' as const })),
  ];
  if (customerId === null && assignees.length > 0) throw new Error('FIXTURE_GROUP_ASSIGNED');
  if (assignees.length > 0) {
    await asOwnerTenant(t.tenantId, async (client) => {
      for (const x of assignees) {
        await client.query(
          'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
          [t.tenantId, customerId, x.userId, x.kind],
        );
      }
    });
  }
  return {
    key: spec.key,
    tenant: spec.tenant,
    loc: spec.loc,
    thread: spec.thread,
    sale: spec.sale?.label ?? null,
    others: spec.others.map((o) => o.label),
    id,
    customerId,
    accountId,
    inboundId,
    outboundId,
    assignees,
  };
}

/** Actors whose chat.view is `assigned` in some assignment (permissions.md §2 / their custom
 * grants): each gets a Q.1 customer of its own (`q1-mine-<key>`). */
function assignedViewers(matrix: DocMatrix, actors: readonly ChatActorRef[]) {
  return actors.filter((x) =>
    x.assignments.some((a) =>
      a.role === 'custom'
        ? x.customGrants?.['chat.view'] === 'assigned'
        : matrix['chat.view']?.[SYSTEM_COLUMNS.indexOf(a.role)] === 'assigned',
    ),
  );
}

export async function buildChatWorld(
  bindHost: (host: string, tenantId: string) => void,
  matrix: DocMatrix,
): Promise<ChatWorld> {
  const world = await buildWorld(bindHost);
  const { a, b } = world;
  const actors: ChatActorRef[] = world.actors.map((x) => ({
    ...chatActorOf(x, x.assignments.some((y) => y.role === 'custom') ? CUSTOM_GRANTS : undefined),
    userId: x.userId,
  }));
  actors.push({
    key: 'saleQ1',
    assignments: [{ loc: 'q1', role: 'sale' }],
    userId: await addStaff(a, [{ loc: 'q1', role: 'sale' }]),
  });
  const noQueueRole = await addRoleWithGrants(
    a,
    Object.entries(SALE_NO_QUEUE_GRANTS).map(([permission, scope]) => ({
      permission: permission as 'chat.view' | 'chat.send',
      scope,
    })),
  );
  actors.push({
    key: 'saleNoQueue',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: SALE_NO_QUEUE_GRANTS,
    userId: await addRoleHolder(a, noQueueRole, 'q1'),
  });
  const viewOnlyRole = await addRoleWithGrants(a, [{ permission: 'chat.view', scope: 'branch' }]);
  actors.push({
    key: 'viewOnly',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: VIEW_ONLY_GRANTS,
    userId: await addRoleHolder(a, viewOnlyRole, 'q1'),
  });
  const ref = (key: string) => {
    const found = actors.find((x) => x.key === key);
    if (found === undefined) throw new Error(`FIXTURE_ACTOR_MISSING ${key}`);
    return { label: key, userId: found.userId };
  };
  const senders = {
    a: ref('owner').userId,
    b: await addStaff(b, [{ loc: 'chain', role: 'owner' }]),
  };
  const accounts = {
    a: {
      q1: await account(a, a.q1, senders.a),
      q3: await account(a, a.q3, senders.a),
    },
    b: { q1: await account(b, b.q1, senders.b) },
  };
  const otherSale = {
    label: 'otherSale',
    userId: await addStaff(a, [{ loc: 'q1', role: 'sale' }]),
  };
  const specs: Spec[] = [
    ...assignedViewers(matrix, actors).map((x): Spec => ({
      key: `q1-mine-${x.key}`,
      tenant: 'a',
      loc: 'q1',
      thread: 'user',
      sale: ref(x.key),
      others: [],
    })),
    { key: 'q1-other', tenant: 'a', loc: 'q1', thread: 'user', sale: otherSale, others: [] },
    { key: 'q1-queue', tenant: 'a', loc: 'q1', thread: 'user', sale: null, others: [] },
    {
      key: 'q1-tech',
      tenant: 'a',
      loc: 'q1',
      thread: 'user',
      sale: null,
      others: [ref('technician')],
    },
    { key: 'q1-group', tenant: 'a', loc: 'q1', thread: 'group', sale: null, others: [] },
    { key: 'q3-queue', tenant: 'a', loc: 'q3', thread: 'user', sale: null, others: [] },
    { key: 'q3-mine-sale', tenant: 'a', loc: 'q3', thread: 'user', sale: ref('sale'), others: [] },
    { key: 'b-q1', tenant: 'b', loc: 'q1', thread: 'user', sale: null, others: [] },
  ];
  const convs: ChatFixture[] = [];
  for (const spec of specs) convs.push(await place({ a, b, accounts, senders }, spec));
  return { world, a, b, actors, accounts, convs, copies: [], senders };
}

function place(cw: Pick<ChatWorld, 'a' | 'b' | 'accounts' | 'senders'>, spec: Spec) {
  const t = tenantOf(cw, spec.tenant);
  const accountId = spec.tenant === 'a' ? cw.accounts.a[spec.loc] : cw.accounts.b.q1;
  if (spec.tenant === 'b' && spec.loc !== 'q1') throw new Error('FIXTURE_NO_ACCOUNT');
  const branchId = spec.loc === 'q1' ? t.q1 : t.q3;
  return build(t, accountId, branchId, cw.senders[spec.tenant], spec);
}

/** A new conversation with the same tenant, branch, account, thread type and assignees as `conv`
 * (fresh customer, fresh inbound and failed staff message), for a route with side effects. */
export async function freshCopy(cw: ChatWorld, conv: ChatFixture): Promise<ChatFixture> {
  // build() stores the sale row first, then the others in spec order: labels pair up by index.
  const saleRow = conv.assignees.find((x) => x.kind === 'sale');
  const otherRows = conv.assignees.filter((x) => x.kind !== 'sale');
  if ((saleRow === undefined) !== (conv.sale === null) || otherRows.length !== conv.others.length) {
    throw new Error('FIXTURE_ASSIGNEES_MISMATCH');
  }
  const copy = await place(cw, {
    key: conv.key,
    tenant: conv.tenant,
    loc: conv.loc,
    thread: conv.thread,
    sale: saleRow === undefined ? null : { label: conv.sale!, userId: saleRow.userId },
    others: otherRows.map((x, i) => ({ label: conv.others[i]!, userId: x.userId })),
  });
  cw.copies.push(copy);
  return copy;
}
