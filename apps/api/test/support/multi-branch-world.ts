// S15-12a: the multi-branch chat test world (expectations: multi-branch-expectations.ts). One
// provisioned tenant (pushTenant: Q.1, Q.3, real system roles, account P = accountQ1 on Q.1) plus
// account S on Q.1 (optionally linked to Q.3 through channel_account_branches) and account R on
// Q.3, and one queue (unassigned, status 'new') 1-1 thread on each account, each with its OWN
// customer: threads must not share a customer, because queue membership is per customer
// (unassignedUserThread checks customer_assignees kind 'sale' by customer_id), so a first reply on
// one thread would auto-assign the sale and pull the other threads out of the queue too. Explicit
// SQL as spa_app in withTenant (invariant 1); no Zalo call (invariant 10).
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { MbAccount } from './multi-branch-expectations.js';
import { type PushTenant, pushTenant } from './push-world.js';

export interface MbWorld extends PushTenant {
  readonly ownerUserId: string;
  readonly accountS: string;
  readonly accountR: string;
  /** One customer per thread (the queue is per customer, so threads must not share one). */
  readonly customerIds: Readonly<Record<MbAccount, string>>;
  /** The queue thread of the customer on each account. */
  readonly conv: Readonly<Record<MbAccount, string>>;
}

export async function mbWorld(label: string): Promise<MbWorld> {
  const t = await pushTenant(label);
  return withTenant(t.tenantId, async (tx) => {
    const owner = (
      await tx.execute(sql`SELECT user_id AS "userId" FROM user_branch_roles
        WHERE role_id = ${t.roleIds.owner} LIMIT 1`)
    ).rows[0] as { userId: string } | undefined;
    if (!owner) throw new Error('FIXTURE_OWNER_MISSING');
    const account = async (branchId: string) => {
      const created = await createChannelAccount(
        tx,
        { tenantId: t.tenantId, branchId, kind: 'zalo_personal', createdBy: owner.userId },
        5,
      );
      if (!created.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      await tx.execute(
        sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${created.id}`,
      );
      return created.id;
    };
    const accountS = await account(t.q1);
    const accountR = await account(t.q3);
    const threads: readonly [MbAccount, string, string][] = [
      ['P', t.accountQ1, t.q1],
      ['S', accountS, t.q1],
      ['R', accountR, t.q3],
    ];
    const conv = {} as Record<MbAccount, string>;
    const customerIds = {} as Record<MbAccount, string>;
    for (const [key, channelAccountId, branchId] of threads) {
      const customerId = uuidv7();
      customerIds[key] = customerId;
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, display_name)
        VALUES (${customerId}, ${t.tenantId}, 'zalo', ${`Khach nhieu co so ${label} ${key}`})`);
      conv[key] = uuidv7();
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${conv[key]}, ${t.tenantId}, ${branchId}, ${channelAccountId}, ${customerId},
          'user', ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    }
    return { ...t, ownerUserId: owner.userId, accountS, accountR, customerIds, conv };
  });
}

export function accountId(w: MbWorld, account: MbAccount): string {
  if (account === 'P') return w.accountQ1;
  return account === 'S' ? w.accountS : w.accountR;
}

/** Links account S to Q.3 (its branch list becomes Q.1 + Q.3). */
export async function linkQ3(w: MbWorld): Promise<void> {
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
      VALUES (${w.tenantId}, ${w.accountS}, ${w.q3})`),
  );
}

/** Revokes the Q.3 link of account S. */
export async function unlinkQ3(w: MbWorld): Promise<void> {
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`DELETE FROM channel_account_branches
      WHERE channel_account_id = ${w.accountS} AND branch_id = ${w.q3}`),
  );
}

/** An inbound customer text on the thread of `account`, sent now; returns its id. */
export async function inboundOn(
  w: MbWorld,
  account: MbAccount,
  text = 'noi dung tin thu',
): Promise<string> {
  const id = uuidv7();
  await withTenant(w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
        received_at)
      VALUES (${id}, ${w.tenantId}, now(), ${w.conv[account]}, ${accountId(w, account)},
        'inbound', 'customer', 'webchat', 'text', ${text}, ${`z-${uuidv7()}`}, now())`),
  );
  return id;
}
