// S15-12b (invariant 2; ADR 0003 M1, M4; permissions.md §2): every cell of expectedChat and
// expectedSend on the world of multi-branch-world.ts (P on Q.1, S on Q.1 + optional Q.3 link, R on
// Q.3), on a real API server and database: detail, queue list, realtime recipients, push.deliver
// (fake transport), send. One world per state: unlinked, linked, linked then unlinked (no cache).
import { createLogger } from '@spamkt/logger';
import { conversationListSchema } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPushDeliveryHandlers,
  type PushDeliveryDeps,
} from '../../src/modules/push/push-delivery.js';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import { conversationVisible, liveRecipients } from '../../src/modules/realtime/recipients.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import {
  type ApiPushConfig,
  type ApiPushDeliveryConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import { createJobLogger, jobProcessor } from '../../src/platform/queue/index.js';
import { send } from '../support/http.js';
import {
  expectedChat,
  expectedSend,
  type MbAccount,
  type MbRole,
} from '../support/multi-branch-expectations.js';
import {
  inboundOn,
  linkQ3,
  type MbWorld,
  mbWorld,
  unlinkQ3,
} from '../support/multi-branch-world.js';
import type { Assignment } from '../support/permission-world.js';
import { type Device, pushCrypto, staffWithDevice } from '../support/push-world.js';
import {
  bindHost,
  call,
  config,
  json,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const sink = { write: () => undefined };
const logger = createLogger('warn', sink);
const jobLogger = createJobLogger('warn', sink);
const PUSH: ApiPushConfig = {
  publicKey: 'BAsyntheticVapidPublicKeyS1512b',
  subject: 'mailto:synthetic@spamkt.vn',
  privateKey: () => 'synthetic-vapid-private-key-s1512b',
};
const LIMITS: ApiPushDeliveryConfig = {
  enabled: true,
  userCap: 10,
  userWindowS: 240,
  cooldownS: 60,
};
const endpoints: string[] = [];
const transport: PushTransport = async (subscription) => {
  endpoints.push(subscription.endpoint);
  return { statusCode: 201 };
};
const deps: PushDeliveryDeps = {
  config: { push: PUSH, pushDelivery: LIMITS },
  permissions,
  crypto: pushCrypto,
  redis,
  logger,
  transport,
};
const ROLES: readonly MbRole[] = [
  'owner',
  'managerQ1',
  'managerQ3',
  'saleQ1',
  'saleQ3',
  'otherTenant',
  'noRole',
];
const ACCOUNTS: readonly MbAccount[] = ['P', 'S', 'R'];
const tenants: string[] = [];
let server: Server;
/** The other tenant (its owner calls its own host with the ids of the world under test). */
let foreign: MbWorld;
let foreignOwner: Staff;

interface Staff {
  readonly userId: string;
  readonly sid: string;
  readonly token: string;
  readonly device: Device;
}
/** Who plays a role, and the tenant (host) it calls. */
type Cast = Readonly<Record<MbRole, { readonly t: MbWorld; readonly who: Staff }>>;

async function world(label: string): Promise<MbWorld> {
  const w = await mbWorld(`mbm-${label}-${uuidv7().slice(-8)}`);
  bindHost(w.host, w.tenantId);
  tenants.push(w.tenantId);
  return w;
}
async function staff(w: MbWorld, assignments: readonly Assignment[]): Promise<Staff> {
  const who = await staffWithDevice(w, assignments);
  return { ...who, token: (await openSession(w.tenantId, who.userId)).token };
}
async function cast(w: MbWorld): Promise<Cast> {
  return {
    owner: { t: w, who: await staff(w, [{ loc: 'chain', role: 'owner' }]) },
    managerQ1: { t: w, who: await staff(w, [{ loc: 'q1', role: 'manager' }]) },
    managerQ3: { t: w, who: await staff(w, [{ loc: 'q3', role: 'manager' }]) },
    saleQ1: { t: w, who: await staff(w, [{ loc: 'q1', role: 'sale' }]) },
    saleQ3: { t: w, who: await staff(w, [{ loc: 'q3', role: 'sale' }]) },
    otherTenant: { t: foreign, who: foreignOwner },
    noRole: { t: w, who: await staff(w, []) },
  };
}

beforeAll(async () => {
  server = await startServer();
  foreign = await world('foreign');
  foreignOwner = await staff(foreign, [{ loc: 'chain', role: 'owner' }]);
}, 60_000);
beforeEach(() => {
  endpoints.length = 0;
});
afterAll(async () => {
  for (const tenantId of tenants) {
    const keys: string[] = [];
    for await (const batch of redis.scanStream({ match: `spamkt:push:*${tenantId}*` })) {
      keys.push(...(batch as string[]));
    }
    if (keys.length > 0) await redis.del(...keys);
  }
  redis.disconnect();
  await server?.app.close();
  await closeDatabase();
});

const get = (t: MbWorld, path: string, who: Staff) => call(server, 'GET', t.host, path, who.token);
async function listed(t: MbWorld, query: string, who: Staff): Promise<string[]> {
  const reply = await get(t, `/conversations${query}`, who);
  expect(reply.status).toBe(200);
  return conversationListSchema.parse(json(reply.text)).items.map((item) => item.id);
}
/** The realtime recipients check for one user (its session is live). */
async function seen(t: MbWorld, who: Staff, id: string): Promise<boolean> {
  const { recipients } = await liveRecipients(
    { permissions, logger },
    t.tenantId,
    new Map([[who.userId, new Set([who.sid])]]),
    async () => [{ visible: conversationVisible(id) }],
  );
  return recipients[0]?.has(who.userId) ?? false;
}
const pushed = (who: Staff) => endpoints.filter((e) => e === who.device.endpoint).length;

interface Cell {
  readonly cell: string;
  readonly detail: number;
  readonly listed: boolean | null;
  readonly realtime: boolean | null;
}
async function checkCell(
  w: MbWorld,
  c: Cast,
  role: MbRole,
  account: MbAccount,
  linked: boolean,
): Promise<[actual: Cell, expected: Cell]> {
  const { t, who } = c[role];
  const want = expectedChat(role, account, linked);
  const id = w.conv[account];
  const cell = `${role} x ${account}`;
  const actual: Cell = {
    cell,
    detail: (await get(t, `/conversations/${id}`, who)).status,
    listed: want.listed === null ? null : (await listed(t, '?queue=unassigned', who)).includes(id),
    realtime: want.realtime === null ? null : await seen(t, who, id),
  };
  return [actual, { cell, detail: want.detail, listed: want.listed, realtime: want.realtime }];
}
/** Every role x account cell; compared as one table so a failure names every wrong cell. */
async function checkMatrix(w: MbWorld, c: Cast, linked: boolean): Promise<void> {
  const actual: Cell[] = [];
  const expected: Cell[] = [];
  for (const role of ROLES) {
    for (const account of ACCOUNTS) {
      const [a, e] = await checkCell(w, c, role, account, linked);
      actual.push(a);
      expected.push(e);
    }
  }
  expect(actual).toEqual(expected);
}

/** Runs push.deliver for a fresh inbound on the thread of `account`, then checks every role. */
async function checkPush(w: MbWorld, c: Cast, account: MbAccount, linked: boolean): Promise<void> {
  const messageId = await inboundOn(w, account);
  await jobProcessor(
    'push',
    createPushDeliveryHandlers(deps),
    jobLogger,
  )({
    data: {
      tenantId: w.tenantId,
      jobId: uuidv7(),
      type: 'push.deliver',
      version: 1,
      data: { messageId },
    },
    attemptsMade: 0,
    opts: { attempts: 8 },
    timestamp: Date.now(),
    moveToDelayed: async () => undefined,
  });
  const wrong: string[] = [];
  for (const role of ROLES) {
    const want = expectedChat(role, account, linked);
    const n = pushed(c[role].who);
    if ((want.pushAtLeastOne && n < 1) || (want.pushNone && n !== 0)) {
      wrong.push(`${role} x ${account}: ${n} push`);
    }
  }
  expect(wrong).toEqual([]);
}

/** Every asserted send cell; the 404 cells first, the owner (whose reply assigns) last. */
async function checkSends(w: MbWorld, c: Cast, linked: boolean): Promise<void> {
  const cells = ROLES.flatMap((role) =>
    ACCOUNTS.map((account) => ({ role, account, want: expectedSend(role, account, linked) })),
  ).filter((x) => x.want !== null);
  cells.sort((a, b) => Number(a.role === 'owner') - Number(b.role === 'owner'));
  const actual: string[] = [];
  const expected: string[] = [];
  for (const { role, account, want } of cells) {
    const { t, who } = c[role];
    const reply = await send(
      server.port,
      'POST',
      `${t.host}:${server.port}`,
      `/conversations/${w.conv[account]}/messages`,
      {
        lines: [['authorization', `Bearer ${who.token}`]],
        body: JSON.stringify({ externalMessageId: uuidv7(), text: 'Da em chao chi' }),
      },
    );
    actual.push(`${role} x ${account}: ${reply.status}`);
    expected.push(`${role} x ${account}: ${want}`);
  }
  expect(actual).toEqual(expected);
}

describe('two-branch chat matrix per Zalo account (S15-12b)', () => {
  it('A: S on Q.1 only', async () => {
    const w = await world('unlinked');
    const c = await cast(w);
    await checkMatrix(w, c, false);
    // Empty boundary: among the three threads, the Q.3 manager's queue holds only R.
    const mine = await listed(w, '?queue=unassigned', c.managerQ3.who);
    const ours = new Set(Object.values(w.conv));
    expect(mine.filter((id) => ours.has(id))).toEqual([w.conv.R]);
    await checkPush(w, c, 'S', false);
    expect(pushed(c.managerQ3.who)).toBe(0);
    await checkSends(w, c, false);
  }, 120_000);

  it('B: after linking S to Q.3', async () => {
    const w = await world('linked');
    const c = await cast(w);
    await linkQ3(w);
    await checkMatrix(w, c, true);
    await checkPush(w, c, 'S', true);
    expect(pushed(c.managerQ3.who)).toBeGreaterThanOrEqual(1);
    await checkSends(w, c, true);
  }, 120_000);

  it('C: after linking then unlinking S from Q.3 (revocation boundary)', async () => {
    const w = await world('revoked');
    const c = await cast(w);
    await linkQ3(w);
    expect((await get(w, `/conversations/${w.conv.S}`, c.managerQ3.who)).status).toBe(200);
    expect(await seen(w, c.managerQ3.who, w.conv.S)).toBe(true);
    await unlinkQ3(w);
    await checkMatrix(w, c, false);
    await checkPush(w, c, 'S', false);
    expect(pushed(c.managerQ3.who)).toBe(0);
    await checkSends(w, c, false);
  }, 120_000);
});
