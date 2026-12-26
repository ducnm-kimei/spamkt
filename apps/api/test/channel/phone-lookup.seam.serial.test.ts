// S11-01c: the whole phone-lookup path on real Postgres and Redis, without Zalo (invariant 10): the
// core client here, and in a forked process the gateway's real supervisor, lookup server and session
// children with the fake SDK (apps/zalo-gateway/src/testing/lookup-seam-host.ts, forked by path
// under the gateway's development loader, never imported). This test scripts each account's
// lookups.json. Serial: it forks processes. Own keys only, never a FLUSH; synthetic numbers only.
import { type ChildProcess, fork } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ZALO_STREAM_INDEX,
  zaloCoreAttemptsKey,
  zaloEventsStreamKey,
  zaloGatewayGroup,
  zaloLookupCommandKey,
  zaloPinnedKey,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  PhoneLookupInputError,
  requestPhoneLookup,
} from '../../src/modules/channel/phone-lookup.client.js';
import { syncPlatformChannelHealth } from '../../src/modules/channel/platform-health-sync.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { connection } from '../support/core-ingest.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const GATEWAY = join(REPO, 'apps/zalo-gateway');
const HOST = join(GATEWAY, 'src/testing/lookup-seam-host.ts');
// The gateway's development loader, read from its manifest as the soak test does (never imported).
const LOADER = (
  JSON.parse(readFileSync(join(GATEWAY, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts
  .dev!.replace(/^node /, '')
  .split(' --watch')[0]!
  .split(' ');
const START_MS = 120_000; // two TypeScript processes compile on a loaded machine
const STOP_MS = 30_000;

type Account = { tenantId: string; channelAccountId: string };

const redis = new Redis(connection);
redis.on('error', () => undefined);
const accounts: Account[] = [];
const codes: string[] = []; // the last log `code` values (stable vocabulary, never payload)
let controlDir = '';
let host: ChildProcess | undefined;
let exited: Promise<unknown> = Promise.resolve();
let a: Account; // tenant A, scanned
let b: Account; // tenant B, scanned
let unscanned: Account; // tenant A: `connected` in the database, no session in the gateway

async function tenant(): Promise<string> {
  return createTestTenant(`Seam ${uuidv7()}`);
}

async function connectedAccount(tenantId: string): Promise<Account> {
  const branchId = uuidv7();
  const createdBy = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: createdBy,
      tenantId,
      fullName: `Owner ${createdBy}`,
      email: `${createdBy}@example.vn`,
    });
  });
  const made = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy, kind: 'zalo_personal' }, 1),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected',
      status_changed_at = now() WHERE id = ${made.id}`);
    await syncPlatformChannelHealth(tx, made.id);
  });
  const account = { tenantId, channelAccountId: made.id };
  accounts.push(account);
  return account;
}

/** What the account's fake SDK answers to `findUser`, keyed by digits; renamed into place. */
function script(account: Account, lookups: Record<string, unknown>) {
  const file = join(controlDir, account.channelAccountId, 'lookups.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(lookups));
  renameSync(`${file}.tmp`, file);
}

const lookup = async (account: Account, phone: string) =>
  (await requestPhoneLookup(redis, { ...account, phone })).result;

beforeAll(async () => {
  const tenantA = await tenant();
  a = await connectedAccount(tenantA);
  unscanned = await connectedAccount(tenantA);
  b = await connectedAccount(await tenant());
  controlDir = mkdtempSync(join(tmpdir(), 'lookup-seam-zca-'));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    NODE_ENV: 'test',
    LOG_LEVEL: 'warn',
    REDIS_HOST: connection.host,
    REDIS_PORT: String(connection.port),
    REDIS_DB: String(connection.db),
    ...(process.env.REDIS_PASSWORD ? { REDIS_PASSWORD: process.env.REDIS_PASSWORD } : {}),
    ZALO_SCRIPTED_SDK_DIR: controlDir,
    LOOKUP_SEAM_ACCOUNTS: JSON.stringify(accounts.map((x) => ({ ...x, scanned: x !== unscanned }))),
  };
  const child = fork(HOST, [], {
    cwd: GATEWAY,
    execArgv: LOADER,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  host = child;
  exited = new Promise((resolve) => child.once('exit', resolve));
  child.stdout?.on('data', (chunk: Buffer) => {
    for (const m of chunk.toString().matchAll(/"code":"([A-Za-z0-9_]{1,64})"/g)) {
      codes.push(m[1]!);
      if (codes.length > 20) codes.shift();
    }
  });
  child.stderr?.resume(); // drained, never read
  let ready = false;
  child.on('message', (m: { type?: string }) => {
    if (m.type === 'ready') ready = true;
  });
  await vi.waitFor(
    () => {
      expect(child.exitCode, `the gateway host exited (${codes.join(',')})`).toBeNull();
      expect(ready, `no live session (${codes.join(',')})`).toBe(true);
    },
    { timeout: START_MS, interval: 100 },
  );
}, START_MS + 10_000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  try {
    if (host && host.exitCode === null && host.signalCode === null) {
      const kill = setTimeout(() => host?.kill('SIGKILL'), STOP_MS);
      if (host.connected) host.send({ type: 'stop' });
      else host.kill('SIGKILL');
      await exited;
      clearTimeout(kill);
    }
    for (const { channelAccountId } of accounts) {
      const stream = zaloEventsStreamKey(channelAccountId);
      await redis.del(
        stream,
        `${stream}:attempts:${zaloGatewayGroup(channelAccountId)}`,
        zaloCoreAttemptsKey(channelAccountId),
        zaloPinnedKey(channelAccountId),
        zaloLookupCommandKey(channelAccountId),
      );
      await redis.srem(ZALO_STREAM_INDEX, channelAccountId);
    }
    if (controlDir) rmSync(controlDir, { recursive: true, force: true });
  } finally {
    await redis.quit();
    await closeDatabase();
  }
}, STOP_MS + 30_000);

// Each case asks for its own numbers: a `found` answer is cached by the gateway per session.
describe('phone lookup through the gateway and its fake-SDK session child', () => {
  it('returns the whole tuple; a non-+84 number reaches the SDK as its digits', async () => {
    script(a, { '16502530000': { uid: 'seam-uid-1', globalId: 'seam-global-1' } });
    await expect(lookup(a, '+16502530000')).resolves.toEqual({
      ...a,
      phone: '+16502530000',
      status: 'found',
      uid: 'seam-uid-1',
      globalId: 'seam-global-1',
      name: 'Smoke Lookup', // PhoneLookupResult.name, the profile's Zalo name
    });
  });

  it('gives a null globalId when Zalo shows none', async () => {
    script(a, { '84912345678': { uid: 'seam-uid-2' } });
    await expect(lookup(a, '0912345678')).resolves.toEqual({
      ...a,
      phone: '+84912345678',
      status: 'found',
      uid: 'seam-uid-2',
      globalId: null,
      name: 'Smoke Lookup', // PhoneLookupResult.name, the profile's Zalo name
    });
  });

  it('asks each tenant account on its own: the same phone, distinct uids', async () => {
    script(a, { '84987654321': { uid: 'seam-uid-a' } });
    script(b, { '84987654321': { uid: 'seam-uid-b' } });
    await expect(lookup(a, '+84987654321')).resolves.toMatchObject({ ...a, uid: 'seam-uid-a' });
    await expect(lookup(b, '+84987654321')).resolves.toMatchObject({ ...b, uid: 'seam-uid-b' });
  });

  it("queues no command for another tenant's account or an invalid phone", async () => {
    const duplicate = vi.spyOn(redis, 'duplicate');
    const foreign = { tenantId: a.tenantId, channelAccountId: b.channelAccountId };
    await expect(lookup(foreign, '+84987654321')).resolves.toMatchObject({
      status: 'not_connected',
    });
    await expect(lookup(a, 'not-a-phone')).rejects.toBeInstanceOf(PhoneLookupInputError);
    expect(duplicate).not.toHaveBeenCalled();
  });

  it('gets not_connected from the gateway for an account with no session', async () => {
    const duplicate = vi.spyOn(redis, 'duplicate');
    await expect(lookup(unscanned, '+84987654321')).resolves.toEqual({
      ...unscanned,
      phone: '+84987654321',
      status: 'not_connected',
    });
    expect(duplicate).toHaveBeenCalledTimes(1); // the core allowed it: the gateway refused
  });

  it.each([
    ['provider_error', '84900000001', { __code: 216 }],
    ['malformed_result', '84900000002', { __malformed: true }],
  ])('types an SDK failure as failed/%s', async (reason, digits, entry) => {
    script(a, { [digits]: entry });
    await expect(lookup(a, `+${digits}`)).resolves.toEqual({
      ...a,
      phone: `+${digits}`,
      status: 'failed',
      reason,
    });
  });
});
