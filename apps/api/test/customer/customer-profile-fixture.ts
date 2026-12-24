// S3-10b: one tenant world for the customer profile, the full phone reveal and the response scan
// (real HTTP, real RLS and permissions, Compose only). Branches B and C, system roles plus custom
// roles, customers with phones, a Zalo identity, tags, assignees, conversations in both branches,
// merged customers, and a second tenant. The doctor is a performer (is_doctor) of branch B. The API log is captured for the leak checks.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import type { Permission } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  customerIdentities,
  customers,
  customerTagDefs,
  customerTags,
  rolePermissions,
  roles,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { config, json, signedIn, type Server, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

export type Key =
  | 'owner'
  | 'mgrB'
  | 'saleB'
  | 'ktvB'
  | 'doctor'
  | 'chatOnly'
  | 'viewAll'
  | 'phoneOnly'
  | 'viewPhoneB'
  /** S15-06a: a branch-scoped editor at B (customer.view + customer.edit branch), since Quản lý
   * (mgrB) holds the customer permissions at all (ADR 0003 M6 / A12). */
  | 'editB'
  | 'ownerT2';
export const PHONE_B = '+84912345678';
export const PHONE_SALE = '+84987654321';
/** Every fixture phone in E.164, national and nine-digit forms. */
export const PHONE_FORMS = [PHONE_B, PHONE_SALE].flatMap((e164) => [
  e164,
  `0${e164.slice(3)}`,
  e164.slice(3),
]);
export const ZALO_UID = `zuid${uuidv7().replaceAll('-', '')}`;
export const ZALO_NAME = 'Hong Zalo';
export const ACCOUNT_NAME = 'Zalo CS B';

export interface ProfileWorld {
  server: Server;
  ta: string;
  tb: string;
  host: string;
  foreignHost: string;
  logs: string[];
  actors: Record<Key, SignedIn>;
  /** kB (B, phone, Zalo identity, tags, ktvB technician, conversations in B and C), kSale (C,
   * saleB sale, phone-like name/address/custom text), kC (C, no phone), kMerged (B, merged into
   * kB), kMerged2 (B, merged into kC), kForeign (tenant B). */
  k: Record<'kB' | 'kSale' | 'kC' | 'kMerged' | 'kMerged2' | 'kForeign', string>;
  B: string;
  C: string;
  cv: Record<'cvB' | 'cvC' | 'cvGroup', string>;
  phoneIdentityB: string;
}

async function customRole(ta: string, name: string, grants: [Permission, 'all' | 'branch'][]) {
  const id = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.insert(roles).values({ id, tenantId: ta, name: `${name} ${id}` });
    await tx.insert(rolePermissions).values(
      grants.map(([permissionKey, scope]) => ({
        tenantId: ta,
        roleId: id,
        permissionKey,
        scope,
      })),
    );
  });
  return id;
}

export async function buildProfileWorld(prefix: string): Promise<ProfileWorld> {
  const host = `${prefix}-${uuidv7()}.spa.localhost`;
  const foreignHost = `${prefix}-foreign-${uuidv7()}.spa.localhost`;
  const logs: string[] = [];
  const [ta, tb] = [await createTestTenant(), await createTestTenant()];
  const keys: Key[] = [
    'owner',
    'mgrB',
    'saleB',
    'ktvB',
    'doctor',
    'chatOnly',
    'viewAll',
    'phoneOnly',
    'viewPhoneB',
    'editB',
    'ownerT2',
  ];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys)
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, `Staff ${key}`)]);
  const actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  const [B, C, F] = [uuidv7(), uuidv7(), uuidv7()];
  const k = {
    kB: uuidv7(),
    kSale: uuidv7(),
    kC: uuidv7(),
    kMerged: uuidv7(),
    kMerged2: uuidv7(),
    kForeign: uuidv7(),
  };
  const cv = { cvB: uuidv7(), cvC: uuidv7(), cvGroup: uuidv7() };
  const [tag1, tag2, phoneIdentityB, phoneIdentitySale] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withTenant(ta, (tx) =>
    tx.insert(branches).values([
      { id: B, tenantId: ta, name: 'Branch B' },
      { id: C, tenantId: ta, name: 'Branch C' },
    ]),
  );
  const custom = {
    chatOnly: await customRole(ta, 'Chat only', [['chat.view', 'all']]),
    viewAll: await customRole(ta, 'View all', [['customer.view', 'all']]),
    phoneOnly: await customRole(ta, 'Phone only', [['customer.phone.full', 'all']]),
    viewPhoneB: await customRole(ta, 'View all', [['customer.view', 'all']]),
    viewPhoneB2: await customRole(ta, 'Phone B', [['customer.phone.full', 'branch']]),
    editB: await customRole(ta, 'Edit B', [
      ['customer.view', 'branch'],
      ['customer.edit', 'branch'],
    ]),
  };
  const account = async (branchId: string) => {
    const made = await withTenant(ta, (tx) =>
      createChannelAccount(
        tx,
        { tenantId: ta, branchId, kind: 'zalo_personal', createdBy: actors.owner.userId },
        10,
      ),
    );
    if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    return made.id;
  };
  const [accB, accC] = [await account(B), await account(C)];
  await asOwnerTenant(ta, (client) =>
    client.query('UPDATE channel_accounts SET display_name = $1 WHERE id = $2', [
      ACCOUNT_NAME,
      accB,
    ]),
  );
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    const assignments: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['saleB', ids.sale, B],
      ['ktvB', ids.technician, B],
      ['doctor', ids.doctor, null],
      ['chatOnly', custom.chatOnly, null],
      ['viewAll', custom.viewAll, null],
      ['phoneOnly', custom.phoneOnly, null],
      ['viewPhoneB', custom.viewPhoneB, null],
      ['viewPhoneB', custom.viewPhoneB2, B],
      ['editB', custom.editB, B],
    ];
    for (const [key, roleId, branchId] of assignments)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actors[key].userId, roleId, branchId });
    // S13-09a: appointments.performer_user_id has a composite FK to branch_performers (0055).
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id, is_doctor)
      VALUES (${ta}, ${B}, ${actors.doctor.userId}, true)`);
    await tx.insert(customers).values([
      {
        id: k.kB,
        tenantId: ta,
        source: 'zalo',
        fullName: 'Nguyễn Thị Hồng',
        displayName: 'Hong Zalo',
        birthDate: '1990-02-28',
        gender: 'female',
        tier: 'vip',
        stage: 'booked',
      },
      {
        id: k.kSale,
        tenantId: ta,
        source: 'zalo',
        displayName: '0987654321',
        address: 'Gọi 0987654321',
        customFields: { note: '0987654321', visits: 3, vip: true },
      },
      { id: k.kC, tenantId: ta, source: 'manual', fullName: 'Khach C' },
      { id: k.kMerged, tenantId: ta, source: 'manual', fullName: 'Merged' },
      { id: k.kMerged2, tenantId: ta, source: 'manual', fullName: 'Merged 2' },
    ]);
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${k.kB}, merged_at = now()
      WHERE id = ${k.kMerged}`);
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${k.kC}, merged_at = now()
      WHERE id = ${k.kMerged2}`);
    await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES
      (${ta}, ${k.kSale}, ${actors.saleB.userId}, 'sale'),
      (${ta}, ${k.kB}, ${actors.ktvB.userId}, 'technician')`);
    await tx.insert(customerTagDefs).values([
      { id: tag1, tenantId: ta, name: 'Alpha', color: 'rose' },
      { id: tag2, tenantId: ta, name: 'Old', color: 'sky' },
    ]);
    await tx.execute(sql`UPDATE customer_tag_defs SET archived_at = now() WHERE id = ${tag2}`);
    await tx.insert(customerTags).values([
      { tenantId: ta, customerId: k.kB, tagId: tag1, createdBy: actors.owner.userId },
      { tenantId: ta, customerId: k.kB, tagId: tag2, createdBy: actors.owner.userId },
    ]);
    await tx.insert(customerIdentities).values({
      tenantId: ta,
      customerId: k.kB,
      kind: 'zalo_uid',
      channelAccountId: accB,
      value: ZALO_UID,
      displayName: ZALO_NAME,
    });
    for (const [id, branchId, accountId, customerId, type] of [
      [cv.cvB, B, accB, k.kB, 'user'],
      [cv.cvC, C, accC, k.kB, 'user'],
      [cv.cvGroup, B, accB, null, 'group'],
    ] as const)
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${id}, ${ta}, ${branchId}, ${accountId}, ${customerId}, ${type},
          ${`thr-${uuidv7()}`}, 'open', now(), now() - ${`${id === cv.cvB ? 1 : 2} hours`}::interval)`);
  });
  await withTenant(tb, async (tx) => {
    await tx.insert(branches).values({ id: F, tenantId: tb, name: 'Foreign' });
    const ids = await seedSystemRoles(tx, tb);
    await tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.ownerT2.userId,
      roleId: ids.owner,
      branchId: null,
    });
    await tx.insert(customers).values({
      id: k.kForeign,
      tenantId: tb,
      source: 'manual',
      fullName: 'Foreign',
    });
  });
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => ((req.headers.host ?? '').startsWith(foreignHost) ? tb : ta),
      },
    },
  );
  const crypto = app.get(CryptoService);
  await withTenant(ta, async (tx) => {
    await crypto.initialize(tx, ta);
    for (const [id, customerId, value] of [
      [phoneIdentityB, k.kB, PHONE_B],
      [phoneIdentitySale, k.kSale, PHONE_SALE],
    ] as const) {
      const index = await crypto.blindIndex(tx, ta, new Sensitive(value), 'phone');
      if (index === null) throw new Error('FIXTURE_NO_BLIND_INDEX');
      await tx.insert(customerIdentities).values({
        id,
        tenantId: ta,
        customerId,
        kind: 'phone',
        value,
        valueBidx: Buffer.from(index, 'hex'),
      });
    }
  });
  await app.listen(0, '127.0.0.1');
  const server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  return { server, ta, tb, host, foreignHost, logs, actors, k, B, C, cv, phoneIdentityB };
}

/** One request as `key` (tenant B's host for ownerT2); a body for POST, or when given. */
export function request(
  w: ProfileWorld,
  key: Key,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: readonly (readonly [string, string])[] = [],
) {
  return send(
    w.server.port,
    method,
    `${key === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${w.actors[key].token}`], ...extraHeaders],
      ...(method === 'POST' || body !== undefined ? { body: JSON.stringify(body ?? {}) } : {}),
    },
  );
}

/** A problem body without its request id (the same-404 comparison). */
export function problemOf(text: string) {
  const body = json(text);
  delete body.requestId;
  return body;
}
