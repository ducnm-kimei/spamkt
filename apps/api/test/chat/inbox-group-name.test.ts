// S27-01a: a group conversation's name comes from channel_contacts.display_name (kind 'group',
// same tenant + channel account + thread id), else conversations.title, else null.
import { type Scope } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, conversations, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { type ConversationAccess } from '../../src/modules/chat/conversation-scope.js';
import {
  findConversationDetail,
  listConversations,
} from '../../src/modules/chat/inbox.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const allScope: Scope = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
type World = { tenantId: string; userId: string; branchId: string; ca1: string; ca2: string };

async function seed(name: string): Promise<World> {
  const tenantId = await createTestTenant(name);
  const w: World = {
    tenantId,
    userId: uuidv7(),
    branchId: uuidv7(),
    ca1: uuidv7(),
    ca2: uuidv7(),
  };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({
      id: w.userId,
      tenantId,
      fullName: 'owner',
      email: `${uuidv7()}@spa.vn`,
      status: 'active',
    });
    await tx.insert(branches).values({ id: w.branchId, tenantId, name: 'Branch' });
    for (const id of [w.ca1, w.ca2]) {
      const made = await createChannelAccount(
        tx,
        { id, tenantId, branchId: w.branchId, kind: 'zalo_personal', createdBy: w.userId },
        10,
      );
      expect(made).toEqual({ ok: true, id });
    }
  });
  return w;
}

const access = (w: World): ConversationAccess => ({
  userId: w.userId,
  view: allScope,
  queue: undefined,
});

async function addGroup(w: World, accountId: string, threadId: string, title: string | null) {
  const id = uuidv7();
  await withTenant(w.tenantId, (tx) =>
    tx.insert(conversations).values({
      id,
      tenantId: w.tenantId,
      branchId: w.branchId,
      channelAccountId: accountId,
      customerId: null,
      threadType: 'group',
      threadId,
      title,
      status: 'new',
      statusAt: new Date(),
      lastMessageAt: new Date(),
    }),
  );
  return id;
}

async function setContact(
  w: World,
  accountId: string,
  kind: 'group' | 'user',
  externalId: string,
  displayName: string | null,
) {
  await asGateway(
    w.tenantId,
    `INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind,
       external_id, display_name, global_id, is_friend, member_count, last_synced_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, NULL, now())`,
    [
      w.tenantId,
      uuidv7(),
      accountId,
      kind,
      externalId,
      displayName,
      kind === 'group' ? null : false,
    ],
  );
}

/** As spa_gateway: the only role that writes channel_contacts (migration 0099). */
async function asGateway(tenantId: string, text: string, params: unknown[]) {
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await query(text, params);
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
}

async function nameOf(w: World, id: string, q?: string) {
  return withTenant(w.tenantId, async (tx) => {
    const listed = await listConversations(tx, access(w), allScope, {
      filters: q === undefined ? {} : { q },
      limit: 50,
      slaMinutes: null,
    });
    const row = listed.rows.find((r) => r.id === id);
    const detail = await findConversationDetail(tx, access(w), allScope, id, undefined);
    return { list: row === undefined ? 'ABSENT' : row.name, detail: detail.name };
  });
}

describe('group conversation name from channel contacts', () => {
  let A: World;
  let B: World;
  beforeAll(async () => {
    A = await seed('Group name A');
    B = await seed('Group name B');
  }, 60_000);

  it('uses the contact name, follows its update and matches q on the current name', async () => {
    const thread = `g-${uuidv7()}`;
    const id = await addGroup(A, A.ca1, thread, null);
    await setContact(A, A.ca1, 'group', thread, 'Nhóm A');
    expect(await nameOf(A, id)).toEqual({ list: 'Nhóm A', detail: 'Nhóm A' });
    expect((await nameOf(A, id, 'nhóm a')).list).toBe('Nhóm A');
    await asGateway(
      A.tenantId,
      `UPDATE channel_contacts SET display_name = 'Nhóm B'
       WHERE tenant_id = $1 AND external_id = $2`,
      [A.tenantId, thread],
    );
    expect(await nameOf(A, id)).toEqual({ list: 'Nhóm B', detail: 'Nhóm B' });
    expect((await nameOf(A, id, 'nhóm a')).list).toBe('ABSENT');
    expect((await nameOf(A, id, 'nhóm b')).list).toBe('Nhóm B');
  });

  it('falls back to the title, then null, when the contact is missing or blank', async () => {
    const t1 = `g-${uuidv7()}`;
    const withTitle = await addGroup(A, A.ca1, t1, 'Cũ');
    expect((await nameOf(A, withTitle)).list).toBe('Cũ');
    await setContact(A, A.ca1, 'group', t1, '   ');
    expect(await nameOf(A, withTitle)).toEqual({ list: 'Cũ', detail: 'Cũ' });
    const t2 = `g-${uuidv7()}`;
    const bare = await addGroup(A, A.ca1, t2, '  ');
    await setContact(A, A.ca1, 'group', t2, null);
    expect(await nameOf(A, bare)).toEqual({ list: null, detail: null });
  });

  it('sees only its own account and tenant, and ignores user contacts', async () => {
    const thread = `g-${uuidv7()}`;
    const a1 = await addGroup(A, A.ca1, thread, null);
    const a2 = await addGroup(A, A.ca2, thread, null);
    const b1 = await addGroup(B, B.ca1, thread, null);
    await setContact(A, A.ca1, 'group', thread, 'A một');
    await setContact(A, A.ca2, 'group', thread, 'A hai');
    await setContact(B, B.ca1, 'group', thread, 'B một');
    expect((await nameOf(A, a1)).list).toBe('A một');
    expect((await nameOf(A, a2)).list).toBe('A hai');
    expect((await nameOf(B, b1)).list).toBe('B một');
    const t = `g-${uuidv7()}`;
    const onlyUser = await addGroup(A, A.ca1, t, 'Tiêu đề');
    await setContact(A, A.ca1, 'user', t, 'Một người');
    expect((await nameOf(A, onlyUser)).list).toBe('Tiêu đề');
  });

  it('does not reveal a group by name for a digit query without the full-phone scope', async () => {
    const thread = `g-${uuidv7()}`;
    const id = await addGroup(A, A.ca1, thread, null);
    await setContact(A, A.ca1, 'group', thread, 'Nhóm 0912');
    const search = (phone: Scope | undefined) =>
      withTenant(A.tenantId, (tx) =>
        listConversations(tx, access(A), phone, {
          filters: { q: '0912' },
          limit: 50,
          slaMinutes: null,
        }),
      );
    expect((await search(undefined)).rows.map((r) => r.id)).not.toContain(id);
    expect((await search(allScope)).rows.map((r) => r.id)).toContain(id);
  });
});
