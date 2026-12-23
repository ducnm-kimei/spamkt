// S3-15d1 (US-PUSH-03…05; brainstorm §3.6; invariants 1, 2, 7, 10): the push.deliver test world. A
// fresh provisioned tenant per call (real system roles), staff with a live session, one Zalo account
// on Q.1, customer threads (optionally with Sale assignees), inbound customer messages of a chosen
// age, and push devices encrypted for real through CryptoService (binding
// push_subscriptions.<column>:<row id>). Explicit SQL as spa_app in withTenant. Endpoints and keys
// are synthetic (never a real push service); every secret is kept in `secrets` so a test can prove
// none of them reaches a log line.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { ConfigKeyProvider } from '../../src/platform/crypto/key-provider.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { TenantKeyRepository } from '../../src/platform/crypto/tenant-key.repository.js';
import { withTenant } from '../../src/platform/db/index.js';
import { type Assignment, addStaff, type RoleRef, type TenantWorld } from './permission-world.js';
import { createProvisionedTenant, createTestPlan } from './provisioned-tenant-fixture.js';
import { config, openSession } from './session-http.js';

export const pushCrypto = new CryptoService(
  new ConfigKeyProvider(config),
  new TenantKeyRepository(),
);
/** Every synthetic endpoint, endpoint path and key a device was given (log leak checks). */
export const secrets: string[] = [];

export interface PushTenant extends TenantWorld {
  /** The Zalo account of Q.1 (threads of Q.1 hang off it). */
  readonly accountQ1: string;
}

export async function pushTenant(label: string): Promise<PushTenant> {
  const planId = await createTestPlan(50, 500);
  const { tenantId } = await createProvisionedTenant({ planId, name: `Spa push ${label}` });
  return withTenant(tenantId, async (tx) => {
    const rows = (await tx.execute(sql`SELECT id, system_key AS "systemKey" FROM roles`)).rows as {
      id: string;
      systemKey: string | null;
    }[];
    const roleIds = Object.fromEntries(
      rows.filter((r) => r.systemKey !== null).map((r) => [r.systemKey, r.id]),
    ) as Record<RoleRef, string>;
    const q1 = ((await tx.execute(sql`SELECT id FROM branches LIMIT 1`)).rows[0] as { id: string })
      .id;
    const q3 = uuidv7();
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${q3}, ${tenantId}, ${`Co so 3 ${label}`})`);
    const [owner] = await tx
      .select({ userId: userBranchRoles.userId })
      .from(userBranchRoles)
      .where(eq(userBranchRoles.roleId, roleIds.owner))
      .limit(1);
    const account = await createChannelAccount(
      tx,
      { tenantId, branchId: q1, kind: 'zalo_personal', createdBy: owner!.userId },
      1,
    );
    if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${account.id}`,
    );
    return {
      tenantId,
      host: `push-${label}.spa.localhost`,
      q1,
      q3,
      roleIds,
      customRoleName: '',
      accountQ1: account.id,
    };
  });
}

export interface Member {
  readonly userId: string;
  readonly sid: string;
}
/** An active staff member with the given assignments and one live session. */
export async function member(t: TenantWorld, assignments: readonly Assignment[]): Promise<Member> {
  const userId = await addStaff(t, assignments);
  return { userId, sid: (await openSession(t.tenantId, userId)).sid };
}

/** A user thread of Q.1 for a fresh customer named `name`, with these Sale assignees. */
export async function addThread(
  t: PushTenant,
  options: { readonly name?: string; readonly sales?: readonly string[] } = {},
): Promise<{ conversationId: string; customerId: string }> {
  const [customerId, conversationId] = [uuidv7(), uuidv7()];
  await withTenant(t.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source,
        display_name) VALUES (${customerId}, ${t.tenantId}, 'zalo',
        ${options.name ?? 'Khach thu push'})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${conversationId}, ${t.tenantId}, ${t.q1}, ${t.accountQ1}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    for (const userId of options.sales ?? []) {
      await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${t.tenantId}, ${customerId}, ${userId}, 'sale')`);
    }
  });
  return { conversationId, customerId };
}

/** An inbound customer text sent `ageS` seconds before the database clock; returns its id. */
export async function addInbound(
  t: PushTenant,
  conversationId: string,
  options: { readonly ageS?: number; readonly text?: string } = {},
): Promise<string> {
  const id = uuidv7();
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
        received_at)
      VALUES (${id}, ${t.tenantId}, now() - make_interval(secs => ${options.ageS ?? 0}),
        ${conversationId}, ${t.accountQ1}, 'inbound', 'customer', 'webchat', 'text',
        ${options.text ?? 'noi dung tin thu'}, ${`z-${uuidv7()}`}, now())`),
  );
  return id;
}

const point = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return ecdh.getPublicKey().toString('base64url');
};
export interface Device {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}
/** A push device of the member's session, encrypted like the API stores it. */
export async function addDevice(t: TenantWorld, who: Member): Promise<Device> {
  const path = randomUUID();
  const device = {
    id: uuidv7(),
    endpoint: `https://fcm.googleapis.com/fcm/send/${path}`,
    p256dh: point(),
    auth: randomBytes(16).toString('base64url'),
  };
  secrets.push(path, device.endpoint, device.p256dh, device.auth);
  await withTenant(t.tenantId, async (tx) => {
    const seal = (column: string, value: string) =>
      pushCrypto.encrypt(
        tx,
        t.tenantId,
        `push_subscriptions.${column}:${device.id}`,
        new Sensitive(Buffer.from(value, 'utf8')),
      );
    await tx.execute(sql`INSERT INTO push_subscriptions (id, tenant_id, user_id, session_id,
        platform, device_label, endpoint_enc, p256dh_enc, auth_enc, key_version, endpoint_bidx)
      VALUES (${device.id}, ${t.tenantId}, ${who.userId}, ${who.sid}, 'android', 'Android',
        ${await seal('endpoint_enc', device.endpoint)}, ${await seal('p256dh_enc', device.p256dh)},
        ${await seal('auth_enc', device.auth)}, 1, ${randomBytes(32)})`);
  });
  return device;
}

/** A member with one live session and one device. */
export async function staffWithDevice(
  t: TenantWorld,
  assignments: readonly Assignment[],
): Promise<Member & { readonly device: Device }> {
  const who = await member(t, assignments);
  return { ...who, device: await addDevice(t, who) };
}
