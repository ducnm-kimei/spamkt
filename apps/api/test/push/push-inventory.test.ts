// S8-13c: real inventory, tenant RLS, permissions, sessions and Redis; only push transport is fake.
import { createECDH, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@spamkt/logger';
import { notificationListSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import {
  createPushDeliveryHandlers,
  PUSH_MAX_AGE_S,
  topicOf,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import { findDeliverableInventoryNotification } from '../../src/modules/push/push-delivery.repository.js';
import { GENERIC_PUSH_BODY } from '../../src/modules/push/push-payload.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { consumptionWorld, type ConsumptionActor } from '../inventory/consumption.fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { pushCrypto } from '../support/push-world.js';
import { config } from '../support/session-http.js';

const scannerPath = fileURLToPath(new URL('../support/log-scan.mjs', import.meta.url));
const { scanLine } = (await import(scannerPath)) as { scanLine(line: string): string[] };

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const calls: { endpoint: string; payload: string }[] = [];
const logs: string[] = [];
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-inventory-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-inventory-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 60 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', { write: (line) => void logs.push(line) }),
  transport: async (subscription, payload) => {
    calls.push({ endpoint: subscription.endpoint, payload });
    return { statusCode: 201 };
  },
};
const runner = createPushDeliveryHandlers(deps)['push.notify']![1] as JobRunner;
let w: Awaited<ReturnType<typeof consumptionWorld>>;
const tenantOf = (actor: ConsumptionActor) =>
  actor === 'ownerB' ? w.tb : actor === 'ownerC' ? w.tc : w.ta;
const job = (tenantId: string): PushJob => ({
  tenantId,
  jobId: uuid(),
  inTenant: (fn) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
const run = (notificationId: string, tenantId = w.ta) =>
  runner.run({ notificationId }, job(tenantId));

async function device(actor: ConsumptionActor) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const subscription = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${uuid()}`,
    keys: {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
  const reply = await w.post(actor, '/push/subscriptions', { subscription });
  expect(reply.status, reply.text).toBe(200);
  return subscription.endpoint;
}
async function notification(actor: ConsumptionActor, ageS = 0) {
  const id = uuid();
  const tenantId = tenantOf(actor);
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
    (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key,created_at)
    VALUES (${id},${tenantId},${w.actors[actor].userId},'inventory_alert',NULL,NULL,
      ${`inventory_alert:${new Date().toISOString().slice(0, 10)}`},now()-make_interval(secs => ${ageS}))`),
  );
  return id;
}
async function revokeManage() {
  await withTenant(w.ta, async (tx) => {
    await lockRbacRevision(tx);
    await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id=${w.actors.mgrA.userId}`);
  });
}
async function restock() {
  const reply = await w.post(
    'owner',
    '/inventory/documents',
    {
      kind: 'receipt',
      warehouseId: w.whA,
      lines: [{ productId: w.p2, enteredUnit: 'ea', enteredQuantity: '30' }],
    },
    uuid(),
  );
  expect(reply.status, reply.text).toBe(201);
}

beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
  await withTenant(w.ta, (tx) => updateTenantProfile(tx, w.ta, { pushPrivacy: false }));
  await asOwnerTenant(w.ta, (c) =>
    c.query(
      `INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by)
      VALUES ($1,$2,$3,20,$4)`,
      [w.ta, w.whA, w.p2, w.actors.owner.userId],
    ),
  );
  calls.length = 0;
  logs.length = 0;
}, 60_000);
afterEach(async () => {
  try {
    if (w)
      for (const tenant of [w.ta, w.tb, w.tc]) {
        const keys: string[] = [];
        for await (const batch of redis.scanStream({
          match: `spamkt:push:*${tenant}*`,
          count: 1000,
        }))
          keys.push(...batch);
        if (keys.length) await redis.del(...keys);
      }
  } finally {
    await w?.close();
  }
});
afterAll(() => redis.disconnect());

it('an owner gets one push with the notification id and counts, never product names, codes or lots', async () => {
  const canaries = ['PRIVATE-INVENTORY-NAME', 'PRIVATE-INVENTORY-CODE', 'PRIVATE-INVENTORY-LOT'];
  const noteCanary = `PRIVATE-INVENTORY-NOTE-${uuid()}`;
  await asOwnerTenant(w.ta, async (c) => {
    await c.query('UPDATE products SET name=$1,code=$2 WHERE id=$3', [
      canaries[0],
      canaries[1],
      w.p2,
    ]);
  });
  const receipt = await w.post(
    'owner',
    '/inventory/documents',
    {
      kind: 'receipt',
      warehouseId: w.whA,
      note: noteCanary,
      lines: [{ productId: w.p2, enteredUnit: 'ea', enteredQuantity: '1', lotCode: canaries[2] }],
    },
    uuid(),
  );
  expect(receipt.status, receipt.text).toBe(201);
  const endpoint = await device('owner');
  const id = await notification('owner');
  await run(id);
  expect(calls.map((call) => call.endpoint)).toEqual([endpoint]);
  expect(JSON.parse(calls[0]!.payload)).toEqual({
    v: 1,
    kind: 'inventory_alert',
    id,
    title: 'spamkt',
    body: '1 dưới mức, 0 sắp hết hạn, 0 đã hết hạn',
  });
  // Only the notification envelope's body key is exempt; scan its actual text separately.
  const { body, ...envelope } = JSON.parse(calls[0]!.payload) as {
    body: string;
    [key: string]: unknown;
  };
  for (const text of [JSON.stringify(envelope), body, ...logs]) expect(scanLine(text)).toEqual([]);
  for (const text of [calls[0]!.payload, ...logs]) {
    for (const canary of [...canaries, noteCanary, w.customerCanary, '+84901234567'])
      expect(text.includes(canary), 'push/log contains a prohibited inventory canary').toBe(false);
  }
  const topic = topicOf({
    kind: 'inventory_alert',
    inventoryId: id,
    counts: { lowStock: 1, expiring: 0, expired: 0, pendingIssues: 0 },
    privacy: false,
    sentAtMs: Date.now(),
    recipients: new Map(),
  });
  expect(topic).toBe(`iv${id.replaceAll('-', '').slice(0, 30)}`);
  expect(topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
});

it('only a manager whose own branch has an alert receives a push with its own counts', async () => {
  const endpoint = await device('mgrA');
  await device('mgrB');
  await run(await notification('mgrA'));
  await run(await notification('mgrB'));
  expect(calls.map((call) => call.endpoint)).toEqual([endpoint]);
  expect(JSON.parse(calls[0]!.payload).body).toBe('1 dưới mức, 0 sắp hết hạn, 0 đã hết hạn');
});

it.each(['doctor', 'sale', 'tech'] as const)(
  '%s cannot receive an inventory alert without manage permission',
  async (actor) => {
    await device(actor);
    await run(await notification(actor));
    expect(calls).toEqual([]);
  },
);

it.each(['permission', 'stock'] as const)(
  'drops a row when %s changed before delivery',
  async (change) => {
    await device('mgrA');
    const id = await notification('mgrA');
    expect(await permissions.effectivePermissions(w.ta, w.actors.mgrA.userId)).toBeDefined();
    await (change === 'permission' ? revokeManage() : restock());
    await run(id);
    expect(calls).toEqual([]);
  },
);

it.each(['permission', 'stock'] as const)(
  'rechecks %s after loading the delivery row, before the send',
  async (change) => {
    await device('mgrA');
    const id = await notification('mgrA');
    const context = job(w.ta);
    let first = true;
    await runner.run(
      { notificationId: id },
      {
        ...context,
        inTenant: async (fn) => {
          const result = await context.inTenant(fn);
          if (first) {
            first = false;
            await (change === 'permission' ? revokeManage() : restock());
          }
          return result;
        },
      },
    );
    expect(calls).toEqual([]);
  },
);

it('a plan without inventory suppresses a row even when stock is alerting', async () => {
  await device('ownerC');
  await asOwnerTenant(w.tc, async (c) => {
    const warehouse = uuid();
    const product = uuid();
    await c.query("INSERT INTO warehouses (id,tenant_id,name) VALUES ($1,$2,'C')", [
      warehouse,
      w.tc,
    ]);
    await c.query(
      `INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
        VALUES ($1,$2,'C','C','consumable','ea',$3)`,
      [product, w.tc, w.actors.ownerC.userId],
    );
    await c.query(
      `INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by)
        VALUES ($1,$2,$3,1,$4)`,
      [w.tc, warehouse, product, w.actors.ownerC.userId],
    );
  });
  const id = await notification('ownerC');
  expect(
    await withTenant(w.tc, (tx) => findDeliverableInventoryNotification(tx, id, PUSH_MAX_AGE_S)),
  ).toBeUndefined();
  await run(id, w.tc);
  expect(calls).toEqual([]);
});

it('another tenant cannot look up or push a notification id', async () => {
  await device('owner');
  await device('ownerB');
  const id = await notification('owner');
  expect(
    await withTenant(w.tb, (tx) => findDeliverableInventoryNotification(tx, id, PUSH_MAX_AGE_S)),
  ).toBeUndefined();
  await run(id, w.tb);
  expect(calls).toEqual([]);
});

it('privacy mode sends only generic copy without digits in the body', async () => {
  await withTenant(w.ta, (tx) => updateTenantProfile(tx, w.ta, { pushPrivacy: true }));
  const endpoint = await device('owner');
  await run(await notification('owner'));
  expect(calls.map((call) => call.endpoint)).toEqual([endpoint]);
  const payload = JSON.parse(calls[0]!.payload);
  expect(payload.body).toBe(GENERIC_PUSH_BODY);
  expect(payload.body).not.toMatch(/\d/);
  expect(Object.keys(payload).sort()).toEqual(['body', 'id', 'kind', 'title', 'v']);
});

it.each(['muted', 'read', 'old', 'inactive'] as const)(
  '%s inventory notifications send nothing',
  async (mode) => {
    await device('mgrA');
    const id = await notification('mgrA', mode === 'old' ? PUSH_MAX_AGE_S + 10 : 0);
    await withTenant(w.ta, async (tx) => {
      if (mode === 'muted')
        await tx.execute(sql`INSERT INTO user_notification_settings (tenant_id,user_id,kinds_disabled)
          VALUES (${w.ta},${w.actors.mgrA.userId},ARRAY['inventory_alert'])`);
      if (mode === 'read')
        await tx.execute(sql`UPDATE notifications SET read_at=now() WHERE id=${id}`);
      if (mode === 'inactive') {
        await lockRbacRevision(tx);
        await tx.execute(sql`UPDATE users SET status='disabled',disabled_at=now()
          WHERE id=${w.actors.mgrA.userId}`);
      }
    });
    await run(id);
    expect(calls).toEqual([]);
  },
);

it('the bell lists inventory_alert without any inventory details', async () => {
  const id = await notification('owner');
  const reply = await w.get('owner', '/notifications');
  expect(reply.status, reply.text).toBe(200);
  const item = notificationListSchema
    .parse(JSON.parse(reply.text))
    .items.find((item) => item.id === id);
  expect(item).toEqual({
    id,
    kind: 'inventory_alert',
    createdAt: expect.any(String),
    readAt: null,
    conversation: null,
    noteId: null,
    campaign: null,
  });
});
