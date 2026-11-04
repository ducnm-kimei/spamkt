// Real Postgres in tools; unique committed fixtures stay under their own tenant (never TRUNCATE).
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV_MASTER_KEY, dekCheckValue, keyCheckValue, seal } from '@spamkt/shared/crypto';
import { eventually } from '@spamkt/shared/testing/eventually';
import { loadGatewayConfig } from '../config.js';
import { createGatewayDb } from '../db/gateway-db.js';
import { createGatewayLogger, GATEWAY_LOG } from '../logger.js';
import { createSupervisor } from '../supervisor/runtime.js';
import type { SessionChild } from '../supervisor/supervisor.js';
import type { SupervisorMessage } from './ipc.js';
import { DbCredentialStore } from './db-credentials.js';

const config = loadGatewayConfig({
  ...process.env,
  NODE_ENV: 'test',
  ZALO_ACCOUNTS: undefined,
  ZALO_CREDENTIALS_KEY_FILE: undefined,
  CRYPTO_MASTER_KEY: DEV_MASTER_KEY,
  CRYPTO_MASTER_KEY_FILE: undefined,
  CRYPTO_MASTER_KEY_VERSION: '1',
  CRYPTO_MASTER_KEYRING_FILE: undefined,
});
const db = createGatewayDb(config.db!);
const store = new DbCredentialStore(db, config.crypto!);
const owner = new pg.Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT ?? '5432'),
  database: process.env.DB_NAME,
  user: process.env.DB_MIGRATOR_USER,
  password: process.env.DB_MIGRATOR_PASSWORD,
  max: 2,
});
const CREDS = {
  cookie: [{ key: 'zpw_sek', value: 'DB-COOKIE-SENTINEL' }],
  imei: 'DB-IMEI-SENTINEL',
  userAgent: 'DB-UA-SENTINEL',
};
const IDENTITY = { selfUid: 'fixture-self-uid', displayName: 'Fixture Name' };
const secretBytes = [CREDS.cookie[0]!.value, CREDS.imei, CREDS.userAgent];
const dir = mkdtempSync(join(tmpdir(), 'gateway-db-'));

async function asOwner<T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  } finally {
    c.release();
  }
}
async function fixture(withDek = true) {
  const tenantId = uuidv7(),
    branch = uuidv7(),
    ids = [uuidv7(), uuidv7()];
  const slug = `s-${uuidv7().replaceAll('-', '').slice(-20)}`;
  await asOwner(tenantId, async (c) => {
    await c.query('INSERT INTO tenants (id, tenant_id, name, slug) VALUES ($1, $1, $2, $3)', [
      tenantId,
      'Gateway test',
      slug,
    ]);
    await c.query('INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES ($1, $2, $3)', [
      uuidv7(),
      tenantId,
      `${slug}.spa.localhost`,
    ]);
    await c.query('INSERT INTO branches (id, tenant_id, name) VALUES ($1, $2, $3)', [
      branch,
      tenantId,
      'Gateway branch',
    ]);
    for (const id of ids)
      await c.query(
        'INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES ($1, $2, $3, $4)',
        [id, tenantId, branch, 'zalo_personal'],
      );
    if (withDek) {
      const master = Buffer.from(DEV_MASTER_KEY, 'base64'),
        dek = randomBytes(32);
      try {
        const wrapped = seal(
          master,
          {
            tenantId,
            purpose: 'dek',
            keyVersion: 1,
            binding: 'tenant_encryption_keys.wrapped_dek_enc:1',
          },
          dek,
        );
        await c.query(
          'INSERT INTO tenant_encryption_keys (id, tenant_id, key_version, wrapped_dek_enc, master_key_version, master_key_kcv, dek_kcv) VALUES ($1,$2,1,$3,1,$4,$5)',
          [uuidv7(), tenantId, wrapped, keyCheckValue(master), dekCheckValue(dek)],
        );
      } finally {
        master.fill(0);
        dek.fill(0);
      }
    }
  });
  return ids.map((channelAccountId) => ({ tenantId, channelAccountId }));
}
let a: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  a = await fixture();
});
afterAll(async () => {
  await db.close();
  await owner.end();
  rmSync(dir, { recursive: true, force: true });
});

describe('DbCredentialStore with spa_gateway', () => {
  it('binds the first save, updates the same identity and rejects another without changing ciphertext', async () => {
    const scope = (await fixture())[0]!;
    const read = () =>
      asOwner(
        scope.tenantId,
        async (c) =>
          (
            await c.query(
              "SELECT self_uid, display_name, encode(session_enc, 'hex') AS hex FROM channel_accounts WHERE id=$1",
              [scope.channelAccountId],
            )
          ).rows[0],
      );
    await store.save(scope, CREDS, IDENTITY);
    const first = await read();
    expect(first).toMatchObject({ self_uid: IDENTITY.selfUid, display_name: IDENTITY.displayName });
    const next = { ...CREDS, imei: 'same-account-new-session' };
    await store.save(scope, next, { ...IDENTITY, displayName: 'Updated Name' });
    const second = await read();
    expect(second.hex).not.toBe(first.hex);
    expect(second).toMatchObject({ self_uid: IDENTITY.selfUid, display_name: 'Updated Name' });
    expect(await store.load(scope)).toEqual(next);
    await store.save(scope, next, { ...IDENTITY, displayName: null }); // no name reported: keep the stored one
    const third = await read();
    expect(third).toMatchObject({ display_name: 'Updated Name' });
    await expect(
      store.save(scope, CREDS, { selfUid: 'different-account', displayName: 'Different Name' }),
    ).rejects.toMatchObject({
      code: 'CREDENTIALS_ACCOUNT_MISMATCH',
      message: 'CREDENTIALS_ACCOUNT_MISMATCH',
    });
    expect(await read()).toEqual(third); // spa_migrator: hex comparison is byte-for-byte
    expect(await store.load(scope)).toEqual(next);
  });

  it('rejects linking one Zalo uid to two active accounts of the tenant without any write', async () => {
    const [first, second] = await fixture();
    const read = () =>
      asOwner(
        first!.tenantId,
        async (c) =>
          (
            await c.query(
              "SELECT id, self_uid, display_name, encode(session_enc, 'hex') AS hex FROM channel_accounts ORDER BY id",
            )
          ).rows,
      );
    await store.save(first!, CREDS, IDENTITY);
    const before = await read();
    await expect(store.save(second!, CREDS, IDENTITY)).rejects.toMatchObject({
      code: 'CREDENTIALS_ACCOUNT_IN_USE',
      message: 'CREDENTIALS_ACCOUNT_IN_USE',
    });
    expect(await read()).toEqual(before);
    expect(await store.load(second!)).toBeNull();
  });

  it('round trips encrypted credentials and binds the ciphertext to the account', async () => {
    await store.save(a[0]!, CREDS, IDENTITY);
    expect(await store.load(a[0]!)).toEqual(CREDS);
    const saved = await db.withTenant(a[0]!.tenantId, (q) => q.readSession(a[0]!.channelAccountId));
    expect(saved?.sessionKeyVersion).toBe(1);
    for (const secret of secretBytes)
      expect(saved!.sessionEnc!.includes(Buffer.from(secret))).toBe(false);
    await asOwner(a[1]!.tenantId, (c) =>
      c.query('UPDATE channel_accounts SET session_enc=$2, session_key_version=1 WHERE id=$1', [
        a[1]!.channelAccountId,
        saved!.sessionEnc,
      ]),
    );
    await expect(store.load(a[1]!)).rejects.toMatchObject({ code: 'CREDENTIALS_DECRYPT_FAILED' });
  });
  it('does not cross tenant boundaries', async () => {
    const foreign = (await fixture())[0]!;
    expect(await store.load({ ...foreign, tenantId: a[0]!.tenantId })).toBeNull();
    await expect(
      store.save({ ...foreign, tenantId: a[0]!.tenantId }, CREDS, IDENTITY),
    ).rejects.toMatchObject({ code: 'CREDENTIALS_ACCOUNT_INACTIVE' });
    expect(await store.load(foreign)).toBeNull();
  });
  it('refuses a removed account and leaves its row unchanged', async () => {
    const scope = (await fixture())[0]!;
    await store.save(scope, CREDS, IDENTITY);
    await asOwner(scope.tenantId, (c) =>
      c.query(
        "UPDATE channel_accounts SET lifecycle='removed', desired_state='stopped', removed_at=now() WHERE id=$1",
        [scope.channelAccountId],
      ),
    );
    const read = () =>
      asOwner(
        scope.tenantId,
        async (c) =>
          (
            await c.query(
              'SELECT session_enc, session_key_version, updated_at FROM channel_accounts WHERE id=$1',
              [scope.channelAccountId],
            )
          ).rows[0],
      );
    const before = await read();
    await expect(store.save(scope, CREDS, IDENTITY)).rejects.toMatchObject({
      code: 'CREDENTIALS_ACCOUNT_INACTIVE',
    });
    expect(await read()).toEqual(before);
  });
  it('refuses to create a DEK for a tenant that has none', async () => {
    const scope = (await fixture(false))[0]!;
    await expect(store.save(scope, CREDS, IDENTITY)).rejects.toMatchObject({
      code: 'CREDENTIALS_DEK_MISSING',
    });
    expect(await store.load(scope)).toBeNull();
  });
  it('lists fixture accounts alongside other tenants in the shared test DB', async () => {
    const own = (await db.listAccounts()).filter((row) => row.tenantId === a[0]!.tenantId);
    expect(own).toHaveLength(2);
    for (const scope of a) expect(own).toContainEqual({ ...scope, desiredState: 'running' });
  });
});

class FakeChild extends EventEmitter implements SessionChild {
  connected = true;
  sent: SupervisorMessage[] = [];
  send(message: SupervisorMessage, cb: (error: Error | null) => void): boolean {
    this.sent.push(message);
    cb(null);
    if (message.type === 'stop')
      queueMicrotask(() => {
        this.connected = false;
        this.emit('disconnect');
        this.emit('exit', 0);
      });
    return true;
  }
  kill(): boolean {
    return true;
  }
}
it('restores a supervisor from DB without QR, session files or sensitive logs', async () => {
  const scope = (await fixture())[0]!;
  const lines: string[] = [];
  // Keep the real store/DB, scope the account directory to this test only; runtime closes once at end.
  const scopedDb = {
    ...db,
    listAccounts: async () => [{ ...scope, desiredState: 'running' as const }],
    close: async () => undefined,
  };
  const boot = () => {
    const children: FakeChild[] = [];
    const sup = createSupervisor(
      {},
      {
        db: scopedDb,
        log: createGatewayLogger('trace', { write: (line: string) => void lines.push(line) }),
        fork: () => {
          const child = new FakeChild();
          children.push(child);
          return child;
        },
      },
      { ...config, dataDir: dir },
    );
    sup.start();
    return { sup, children };
  };
  await asOwner(scope.tenantId, (c) =>
    c.query('UPDATE channel_accounts SET self_uid=$2 WHERE id=$1', [
      scope.channelAccountId,
      'fixture-self-uid',
    ]),
  );
  const first = boot();
  await eventually(() =>
    expect(first.children[0]?.sent[0]).toMatchObject({
      type: 'start',
      credentials: null,
      account: { selfUid: 'fixture-self-uid' },
    }),
  );
  first.children[0]!.emit('message', {
    type: 'credentials',
    ...scope,
    credentials: CREDS,
    ...IDENTITY,
  });
  await eventually(() =>
    expect(lines.some((l) => JSON.parse(l).msg === GATEWAY_LOG.credentialsSaved)).toBe(true),
  );
  await first.sup.stop();
  const second = boot();
  await eventually(() =>
    expect(second.children[0]?.sent[0]).toMatchObject({ type: 'start', credentials: CREDS }),
  );
  expect(second.sup.view(scope.channelAccountId)?.qr).toBeNull();
  await second.sup.stop();
  expect(existsSync(join(dir, 'sessions'))).toBe(false);
  expect(lines.join('')).not.toContain('qr_required');
  for (const secret of [...secretBytes, IDENTITY.selfUid, IDENTITY.displayName])
    expect(lines.join('')).not.toContain(secret);
});
