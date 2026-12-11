// S15-04b (ADR 0003 M5; permissions.md §7.1 items 2g, 3; §7.13; invariants 1, 2, 3): the people
// of a conversation follow its Zalo account's branch list (channel_account_branches), never
// conversations.branch_id: the SLA recipients (an assignee, or chat.assign covering one listed
// branch), the mentionable staff and the assignee candidates (a role at a listed branch or
// chain-wide, then their own permissions), and the Q-36 (a) assign target (every other 1-1 thread
// of the customer within chat.assign, each by its own account's list). One fresh provisioned
// tenant per test (push-world), its account created at Q.1; link()/unlink() add or remove Q.3.
import { assigneeCandidateListSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountBranchIdsSql } from '../../src/modules/channel/channel-health.repository.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { slaRecipients } from '../../src/modules/chat/sla/sla-recipients.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { type Assignment, addStaff } from '../support/permission-world.js';
import { addThread, type PushTenant, pushTenant } from '../support/push-world.js';
import {
  bindHost,
  call,
  codeOf,
  json,
  openSession,
  type Server,
  type SignedIn,
  startServer,
} from '../support/session-http.js';

let server: Server;

beforeAll(async () => {
  server = await startServer();
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

async function world(label: string): Promise<PushTenant> {
  const t = await pushTenant(`mp-${label}-${uuidv7().slice(-8)}`);
  bindHost(t.host, t.tenantId);
  return t;
}
/** Q.3 joins (link) or leaves (unlink) the branch list of `account` (default: the Q.1 one). */
const link = (t: PushTenant, account = t.accountQ1) =>
  withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
      VALUES (${t.tenantId}, ${account}, ${t.q3})`),
  );
const unlink = (t: PushTenant) =>
  withTenant(t.tenantId, (tx) =>
    tx.execute(sql`DELETE FROM channel_account_branches
      WHERE channel_account_id = ${t.accountQ1} AND branch_id = ${t.q3}`),
  );

async function staff(t: PushTenant, assignments: readonly Assignment[]): Promise<SignedIn> {
  return openSession(t.tenantId, await addStaff(t, assignments));
}
/** The provisioned owner (chain-wide role), made active: provisioning leaves them `invited`. */
const ownerOf = (t: PushTenant) =>
  withTenant(t.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT user_id::text AS id
      FROM user_branch_roles WHERE role_id = ${t.roleIds.owner} ORDER BY user_id LIMIT 1`);
    const id = rows[0]!.id;
    await tx.execute(sql`UPDATE users SET status = 'active' WHERE id = ${id}::uuid`);
    return id;
  });

/** slaRecipients for a conversation, with its account's branch list read as sla-check does. */
const recipients = (t: PushTenant, conversationId: string) =>
  withTenant(t.tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      accountId: string;
      branchIds: string[];
      customerId: string | null;
    }>(sql`SELECT channel_account_id::text AS "accountId",
        ${accountBranchIdsSql(sql`conversations.channel_account_id`)} AS "branchIds",
        customer_id::text AS "customerId"
      FROM conversations WHERE id = ${conversationId}::uuid`);
    const { accountId, branchIds, customerId } = rows[0]!;
    return slaRecipients(tx, {
      id: conversationId,
      channelAccountId: accountId,
      branchIds,
      customerId,
    });
  });

const post = (t: PushTenant, path: string, who: SignedIn, body: unknown) =>
  send(server.port, 'POST', `${t.host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${who.token}`]],
    body: JSON.stringify(body),
  });
const note = (t: PushTenant, conversationId: string, who: SignedIn, mentionUserIds: string[]) =>
  post(t, `/conversations/${conversationId}/notes`, who, { body: 'Nho goi lai', mentionUserIds });
async function candidates(t: PushTenant, conversationId: string, who: SignedIn) {
  const reply = await call(
    server,
    'GET',
    t.host,
    `/conversations/${conversationId}/assignees/candidates`,
    who.token,
  );
  expect(reply.status).toBe(200);
  return assigneeCandidateListSchema.parse(json(reply.text)).items.map((item) => item.userId);
}

describe('SLA recipients by the account branch list (cases 1-4, 8)', () => {
  it('alerts both managers while Q.3 is listed, never a stranger Sale (cases 1, 2, 4)', async () => {
    const t = await world('sla');
    const owner = await ownerOf(t);
    const m1 = await staff(t, [{ loc: 'q1', role: 'manager' }]);
    const m3 = await staff(t, [{ loc: 'q3', role: 'manager' }]);
    const s3 = await staff(t, [{ loc: 'q3', role: 'sale' }]);
    const { conversationId } = await addThread(t);

    await link(t);
    const linked = await recipients(t, conversationId);
    expect(linked).toEqual(expect.arrayContaining([owner, m1.userId, m3.userId]));
    expect(linked).not.toContain(s3.userId);

    await unlink(t);
    const alone = await recipients(t, conversationId);
    expect(alone).toEqual(expect.arrayContaining([owner, m1.userId]));
    expect(alone).not.toContain(m3.userId);
    expect(alone).not.toContain(s3.userId);
  });

  it('puts the Q.1 Sale assignee first (case 3)', async () => {
    const t = await world('sla-first');
    const s1 = await staff(t, [{ loc: 'q1', role: 'sale' }]);
    const m3 = await staff(t, [{ loc: 'q3', role: 'manager' }]);
    await link(t);
    const { conversationId } = await addThread(t, { sales: [s1.userId] });
    const found = await recipients(t, conversationId);
    expect(found[0]).toBe(s1.userId);
    expect(found).toContain(m3.userId);
  });

  it('never alerts staff of another tenant (case 8)', async () => {
    const t = await world('sla-own');
    const foreign = await world('sla-foreign');
    const strangers = [
      await ownerOf(foreign),
      (await staff(foreign, [{ loc: 'chain', role: 'manager' }])).userId,
      (await staff(foreign, [{ loc: 'q1', role: 'manager' }])).userId,
    ];
    await link(t);
    const { conversationId } = await addThread(t);
    const owner = await ownerOf(t);
    const found = await recipients(t, conversationId);
    expect(found).toContain(owner);
    for (const id of strangers) expect(found).not.toContain(id);
  });
});

describe('mentions and assignee candidates by the account branch list (cases 5, 6, 8)', () => {
  it('a Q.3 manager may be mentioned while Q.3 is listed, 422 once unlinked (case 5)', async () => {
    const t = await world('mention');
    const m1 = await staff(t, [{ loc: 'q1', role: 'manager' }]);
    const m3 = await staff(t, [{ loc: 'q3', role: 'manager' }]);
    const { conversationId } = await addThread(t);
    await link(t);
    expect((await note(t, conversationId, m1, [m3.userId])).status).toBe(201);
    await unlink(t);
    expect(codeOf(await note(t, conversationId, m1, [m3.userId]))).toBe('422 MENTION_NOT_ALLOWED');
  });

  it('suggests a Q.3 Sale to the Q.1 manager only while Q.3 is listed (cases 6, 8)', async () => {
    const t = await world('cand');
    const foreign = await world('cand-foreign');
    const m1 = await staff(t, [{ loc: 'q1', role: 'manager' }]);
    const s3 = await staff(t, [{ loc: 'q3', role: 'sale' }]);
    const strangers = [
      (await staff(foreign, [{ loc: 'chain', role: 'sale' }])).userId,
      (await staff(foreign, [{ loc: 'q1', role: 'sale' }])).userId,
    ];
    const { conversationId } = await addThread(t);
    await link(t);
    const linked = await candidates(t, conversationId, m1);
    expect(linked).toContain(s3.userId);
    for (const id of strangers) expect(linked).not.toContain(id);
    await unlink(t);
    expect(await candidates(t, conversationId, m1)).not.toContain(s3.userId);
  });
});

describe('the assign target, Q-36 (a) (case 7)', () => {
  it('a Q.3 manager cannot assign while the customer has a 1-1 thread on a Q.1-only account', async () => {
    const t = await world('target');
    const owner = await ownerOf(t);
    const m3 = await staff(t, [{ loc: 'q3', role: 'manager' }]);
    const s3 = await staff(t, [{ loc: 'q3', role: 'sale' }]);
    // A thread on the Q.1 account (list {Q.1}), then a thread of the same customer on a Q.3 account.
    const { customerId } = await addThread(t);
    const conversationId = uuidv7();
    await withTenant(t.tenantId, async (tx) => {
      const account = await createChannelAccount(
        tx,
        { tenantId: t.tenantId, branchId: t.q3, kind: 'zalo_personal', createdBy: owner },
        1,
      );
      if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${conversationId}, ${t.tenantId}, ${t.q3}, ${account.id}, ${customerId}, 'user',
          ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    });
    const assign = () =>
      post(t, `/conversations/${conversationId}/assignees`, m3, {
        userId: s3.userId,
        kind: 'sale',
      });

    expect(codeOf(await assign())).toBe('404 NOT_FOUND');
    await link(t);
    expect((await assign()).status).toBe(201);
  });
});
