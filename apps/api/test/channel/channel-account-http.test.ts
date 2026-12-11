// S2-11c: real HTTP guards, tenant hosts, bounded public views and ephemeral QR reads.
// Only Compose Postgres/Redis; no gateway and no external service.
import type { AddressInfo } from 'node:net';
import { createLogger, LOG } from '@spamkt/logger';
import {
  channelAccountListSchema,
  channelAccountSchema,
  channelAccountQrSchema,
  zaloQrKey,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { SESSION_CHECK_RETRY_AFTER_S } from '../../src/modules/auth/auth.guard.js';
import {
  createChannelAccount,
  findActiveChannelAccount,
} from '../../src/modules/channel/channel-account.repository.js';
import {
  ChannelQrReader,
  ChannelQrUnavailableError,
} from '../../src/modules/channel/channel-qr.js';
import { messageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { message } from '../support/core-ingest.js';
import { send, type Reply } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  signedIn,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST_A = `ch-a-${uuidv7()}.spa.localhost`;
const HOST_B = `ch-b-${uuidv7()}.spa.localhost`;
let server: Server;
let tenantA: string;
let tenantB: string;
let owner: SignedIn;
let manager: SignedIn;
let sale: SignedIn;
let ownerB: SignedIn;
let foreignAccount: string;
let foreignBranch: string;
const lines: string[] = [];
const keys = new Set<string>();
const redis = new Redis({ ...redisOptions(config.redis), lazyConnect: true });
redis.on('error', () => undefined);

function noSecrets(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    expect(['selfUid', 'sessionEnc', 'sessionKeyVersion', 'sendLimits']).not.toContain(key);
    noSecrets(child);
  }
}
async function call(
  method: string,
  path: string,
  token = owner.token,
  body?: unknown,
  host = HOST_A,
) {
  const reply = await send(server.port, method, `${host}:${server.port}`, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: [['authorization', `Bearer ${token}`]],
  });
  expect(reply.headers['cache-control'], `${method} ${path}: ${reply.status}`).toBe('no-store');
  if (reply.status < 300 && reply.text) noSecrets(json(reply.text));
  return reply;
}
async function branch(tenantId = tenantA) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(branches).values({ id, tenantId, name: `Branch ${id}` }),
  );
  return id;
}
async function account(tenantId = tenantA, createdBy = owner.userId) {
  const branchId = await branch(tenantId);
  const result = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, kind: 'zalo_personal', createdBy }, 1),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return { id: result.id, branchId };
}
const list = async (query = '', token = owner.token, host = HOST_A) => {
  const reply = await call('GET', `/channel-accounts${query}`, token, undefined, host);
  expect(reply.status).toBe(200);
  return channelAccountListSchema.parse(json(reply.text));
};

beforeAll(async () => {
  tenantA = await createTestTenant(`Channel HTTP A ${uuidv7()}`);
  tenantB = await createTestTenant(`Channel HTTP B ${uuidv7()}`);
  owner = await signedIn(tenantA, `Owner ${uuidv7()}`);
  manager = await signedIn(tenantA, `Manager ${uuidv7()}`);
  sale = await signedIn(tenantA, `Sale ${uuidv7()}`);
  ownerB = await signedIn(tenantB, `Owner B ${uuidv7()}`);
  for (const [tenantId, assignments] of [
    [
      tenantA,
      [
        [owner, 'owner'],
        [manager, 'manager'],
        [sale, 'sale'],
      ],
    ],
    [tenantB, [[ownerB, 'owner']]],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      const ids = await seedSystemRoles(tx, tenantId);
      for (const [user, role] of assignments) {
        await tx.insert(userBranchRoles).values({
          tenantId,
          userId: user.userId,
          roleId: ids[role],
          branchId: null,
        });
      }
    });
  }
  const foreign = await account(tenantB, ownerB.userId);
  foreignAccount = foreign.id;
  foreignBranch = foreign.branchId;
  const app = await createApp(
    config,
    createLogger('debug', {
      write: (line) => {
        lines.push(line);
      },
    }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => {
          const host = (req.headers.host ?? '').split(':', 1)[0];
          if (host === HOST_A) return tenantA;
          if (host === HOST_B) return tenantB;
          throw new Error('UNKNOWN_TEST_HOST');
        },
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
});
afterAll(async () => {
  try {
    if (keys.size) await redis.del(...keys);
  } finally {
    redis.disconnect();
    await server?.app.close();
    await closeDatabase();
  }
});

const routes = [
  ['GET', '', 200],
  ['POST', '', 201],
  ['GET', '/:id/qr', 200],
  ['POST', '/:id/rescan', 200],
  ['DELETE', '/:id', 204],
] as const;
describe.each(routes)('%s /channel-accounts%s', (method, suffix, status) => {
  const path = (id: string) => `/channel-accounts${suffix.replace(':id', id)}`;
  const body = (branchId: string) =>
    method === 'POST' ? (suffix === '' ? { branchId } : { confirm: true }) : undefined;

  it('owner succeeds with the shared response contract', async () => {
    const target = suffix === '' ? { id: uuidv7(), branchId: await branch() } : await account();
    const reply = await call(method, path(target.id), owner.token, body(target.branchId));
    expect(reply.status).toBe(status);
    if (status === 204) expect(reply.text).toBe('');
    else {
      const schema =
        method === 'GET' && suffix === ''
          ? channelAccountListSchema
          : suffix === '/:id/qr'
            ? channelAccountQrSchema
            : channelAccountSchema;
      schema.parse(json(reply.text));
    }
  });

  // S15-03c: the system Manager holds channel.connect at branch; its cases live in
  // channel-connect-manager-http.test.ts.
  it('system Sale is denied before input reads', async () => {
    const target = await account();
    for (const actor of [sale]) {
      for (const id of [target.id, foreignAccount, 'not-a-uuid']) {
        expect(codeOf(await call(method, path(id), actor.token, body(foreignBranch)))).toBe(
          '403 PERMISSION_DENIED',
        );
      }
    }
  });

  it('foreign records are invisible; malformed input is 400', async () => {
    if (method === 'GET' && suffix === '') {
      expect((await list(`?branchId=${foreignBranch}`)).items).toEqual([]);
      const ownB = await list(`?branchId=${foreignBranch}`, ownerB.token, HOST_B);
      expect(ownB.items.map((a) => a.id)).toEqual([foreignAccount]);
      expect(codeOf(await call(method, '/channel-accounts?cursor=invalid'))).toBe(
        '400 BAD_REQUEST',
      );
    } else {
      expect(
        codeOf(await call(method, path(foreignAccount), owner.token, body(foreignBranch))),
      ).toBe('404 NOT_FOUND');
      expect(codeOf(await call(method, path('not-a-uuid'), owner.token, body('not-a-uuid')))).toBe(
        '400 BAD_REQUEST',
      );
      expect(codeOf(await call(method, path(uuidv7()), owner.token, body(uuidv7())))).toBe(
        '404 NOT_FOUND',
      );
    }
    expect(codeOf(await call(method, path(uuidv7()), ownerB.token, body(foreignBranch)))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
  });
});

describe('channel account HTTP lifecycle', () => {
  it('connect enforces limit, strict body and archived branch rules', async () => {
    const branchId = await branch();
    const created = await call('POST', '/channel-accounts', owner.token, { branchId });
    expect(created.status).toBe(201);
    const row = channelAccountSchema.parse(json(created.text));
    expect(row).toMatchObject({
      branchId,
      kind: 'zalo_personal',
      desiredState: 'running',
      sessionState: 'qr_required',
    });
    expect(codeOf(await call('POST', '/channel-accounts', owner.token, { branchId }))).toBe(
      '409 CHANNEL_ACCOUNT_LIMIT',
    );
    expect(
      codeOf(
        await call('POST', '/channel-accounts', owner.token, { branchId, kind: 'zalo_personal' }),
      ),
    ).toBe('400 BAD_REQUEST');
    const archived = await branch();
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`
        UPDATE branches SET status = 'archived', archived_at = now() WHERE id = ${archived}
      `),
    );
    expect(
      codeOf(await call('POST', '/channel-accounts', owner.token, { branchId: archived })),
    ).toBe('409 BRANCH_ARCHIVED');
  });

  it('rescan accepts an absent/empty body and requires confirmation when connected', async () => {
    const target = await account();
    const path = `/channel-accounts/${target.id}/rescan`;
    for (const body of [undefined, {}]) {
      const reply = await call('POST', path, owner.token, body);
      expect(reply.status).toBe(200);
      channelAccountSchema.parse(json(reply.text));
    }
    await withTenant(tenantA, (tx) =>
      tx.execute(sql`
        UPDATE channel_accounts SET session_state = 'connected', updated_at = now() WHERE id = ${target.id}
      `),
    );
    for (const body of [undefined, {}, { confirm: false }]) {
      expect(codeOf(await call('POST', path, owner.token, body))).toBe(
        '409 CHANNEL_RESCAN_CONFIRM_REQUIRED',
      );
    }
    const confirmed = await call('POST', path, owner.token, { confirm: true });
    expect(confirmed.status).toBe(200);
    channelAccountSchema.parse(json(confirmed.text));
    for (const body of [null, { confirm: 'yes' }, { extra: true }]) {
      expect(codeOf(await call('POST', path, owner.token, body))).toBe('400 BAD_REQUEST');
    }
  });

  it('serves an expiring QR without logging the image, Redis key or session data', async () => {
    const target = await account();
    const key = zaloQrKey(target.id);
    keys.add(key);
    const image = 'iVBORw0KGgo' + 'A'.repeat(64);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await redis.set(key, JSON.stringify({ tenantId: tenantA, image, expiresAt }), 'PX', 60000);
    lines.length = 0;
    const reply = await call('GET', `/channel-accounts/${target.id}/qr`);
    expect(reply.status).toBe(200);
    expect(channelAccountQrSchema.parse(json(reply.text)).qr).toEqual({ image, expiresAt });
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(image);
      expect(line).not.toContain('zalo:qr:');
      expect(line).not.toContain('session');
    }
    await redis.del(key);
    const empty = await call('GET', `/channel-accounts/${target.id}/qr`);
    expect(channelAccountQrSchema.parse(json(empty.text)).qr).toBeNull();
  });

  it('QR unavailability returns a quiet no-store 503 with Retry-After', async () => {
    const target = await account();
    const spy = vi
      .spyOn(server.app.get(ChannelQrReader), 'read')
      .mockRejectedValueOnce(new ChannelQrUnavailableError());
    try {
      lines.length = 0;
      const reply = await call('GET', `/channel-accounts/${target.id}/qr`);
      expect(codeOf(reply)).toBe('503 SERVICE_UNAVAILABLE');
      expect(reply.headers['retry-after']).toBe(String(SESSION_CHECK_RETRY_AFTER_S));
      const logs = lines.map((line) => json(line));
      expect(logs).toContainEqual(
        expect.objectContaining({ level: 'warn', msg: LOG.requestCompleted, statusCode: 503 }),
      );
      expect(logs.filter((line) => line.msg === LOG.requestFailed)).toEqual([]);
      expect(logs.filter((line) => line.level === 'error' || line.level === 'fatal')).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('lists only own active accounts, with bounded pagination and strict filters', async () => {
    const a = await account();
    const b = await account();
    const first = await list('?limit=1');
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBe(first.items[0]!.id);
    const second = await list(`?limit=1&cursor=${first.nextCursor}`);
    expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
    expect((await list(`?branchId=${a.branchId}`)).items.map((r) => r.id)).toEqual([a.id]);
    expect((await list(`?branchId=${b.branchId}`)).items.map((r) => r.id)).toEqual([b.id]);
    expect((await list()).items.map((r) => r.id)).not.toContain(foreignAccount);
    for (const q of ['limit=0', 'limit=101', 'limit=abc', 'branchId=bad', 'extra=1']) {
      expect(codeOf(await call('GET', `/channel-accounts?${q}`))).toBe('400 BAD_REQUEST');
    }
  });

  it('remove returns an empty 204, hides the account and preserves its conversation', async () => {
    const target = await account();
    const event = message({
      tenantId: tenantA,
      channelAccountId: target.id,
      kind: 'zalo_personal',
    } as Parameters<typeof message>[0]);
    const history = () =>
      withTenant(
        tenantA,
        async (tx) =>
          (
            await tx.execute<{ id: string }>(sql`
            SELECT id FROM conversations WHERE channel_account_id = ${target.id}
          `)
          ).rows,
      );
    await withTenant(tenantA, async (tx) => {
      const row = await findActiveChannelAccount(tx, target.id, 'no_key_update');
      if (!row) throw new Error('FIXTURE_ACCOUNT_MISSING');
      const locked = { ...row, statusOrderAt: row.lastStatusAt ?? row.statusChangedAt };
      await messageHandler(
        tx,
        locked,
        event,
        {
          streamKey: `zalo:events:${target.id}`,
          id: '1-0',
          streamAt: new Date(),
          channelAccountId: target.id,
          tenantId: tenantA,
          appendId: uuidv7(),
          kind: 'event',
          eventType: 'message',
          rawAppendId: null,
          payload: event,
        },
        null,
      );
    });
    const before = await history();
    expect(before).toHaveLength(1);
    const removed: Reply = await call('DELETE', `/channel-accounts/${target.id}`);
    expect([removed.status, removed.text]).toEqual([204, '']);
    expect((await list(`?branchId=${target.branchId}`)).items).toEqual([]);
    for (const [method, suffix] of [
      ['GET', '/qr'],
      ['POST', '/rescan'],
      ['DELETE', ''],
    ] as const) {
      expect(
        codeOf(
          await call(
            method,
            `/channel-accounts/${target.id}${suffix}`,
            owner.token,
            method === 'POST' ? {} : undefined,
          ),
        ),
      ).toBe('404 NOT_FOUND');
    }
    expect(await history()).toEqual(before);
  });
});
