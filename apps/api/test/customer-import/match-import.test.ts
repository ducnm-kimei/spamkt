// Match import end to end (customer-import-match-spec.md §9) on real HTTP, RLS, Postgres and MinIO:
// preview, confirmation, the job, both lists and their downloads. Invented names and phones.
import { request as httpRequest } from 'node:http';
import {
  CUSTOMER_MATCH_HEADERS,
  CUSTOMER_MATCH_REASON_HEADER,
  type CustomerMatchImport,
  customerMatchImportSchema,
  type CustomerMatchRow,
  customerMatchRowsSchema,
  type Permission,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { insertPhoneIdentity } from '../../src/modules/customer/customer-write.repository.js';
import { createFilePurgeHandlers } from '../../src/modules/customer/file-purge.job.js';
import { isCleanProvisional } from '../../src/modules/customer/customer-global-id.js';
import { CUSTOMER_IMPORT_HANDLERS } from '../../src/modules/customer/import/import.job.js';
import { loadProfiles } from '../../src/modules/customer/import/match-import.repository.js';
import { workbook } from '../../src/modules/customer/import/import-template.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
} from '../customer/customer-profile-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { type SignedIn, signedIn } from '../support/session-http.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BASE = '/customers/match-imports';
type Who = Key | SignedIn;
type Runner = Parameters<JobRunner['run']>[1];
let w: ProfileWorld;
let account: string;
let storage: ImportStorage;
let crypto: CryptoService;
let job: JobRunner;

function call(who: Who, method: 'GET' | 'POST', path: string, body?: Uint8Array) {
  const host = `${who === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`;
  const token = typeof who === 'string' ? w.actors[who].token : who.token;
  return new Promise<{ status: number; text: string; bytes: Buffer }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: w.server.port,
        path,
        method,
        headers: {
          host,
          origin: `http://${host}`,
          'sec-fetch-site': 'same-origin',
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': XLSX, 'content-length': String(body.byteLength) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, text: bytes.toString('utf8'), bytes });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const q = async <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(w.ta, async (tx) => (await tx.execute<T>(query)).rows);

/** A customer made from Zalo; `friend: false` is a person whose contact has no customer link. */
async function zaloCustomer(
  alias: string | null,
  more: {
    fullName?: string;
    displayName?: string;
    code?: string;
    phone?: string;
    friend?: boolean;
    source?: string;
  } = {},
): Promise<string> {
  const id = uuidv7();
  const uid = `u${uuidv7().replaceAll('-', '')}`;
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name, display_name,
        customer_code, nickname)
      VALUES (${id}, ${w.ta}, ${more.source ?? 'zalo_sync'}, ${more.fullName ?? null}, ${more.displayName ?? null},
        ${more.code ?? null}, ${alias})`);
    await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
        channel_account_id, value)
      VALUES (${uuidv7()}, ${w.ta}, ${id}, 'zalo_uid', ${account}, ${uid})`);
    if (more.phone)
      await insertPhoneIdentity(tx, {
        customerId: id,
        e164: more.phone,
        bidx: await bidxOf(tx, more.phone),
      });
  });
  if (alias !== null)
    await asOwnerTenant(w.ta, (client) =>
      client.query(
        `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
           display_name, alias_name, is_friend, customer_id, last_synced_at)
         VALUES ($1, $2, $3, 'user', $4, 'Zalo', $5, $6, $7, now())`,
        [
          uuidv7(),
          w.ta,
          account,
          uid,
          alias,
          more.friend !== false,
          more.friend === false ? null : id,
        ],
      ),
    );
  return id;
}
async function bidxOf(tx: Parameters<Parameters<typeof withTenant>[1]>[0], phone: string) {
  const index = await crypto.blindIndex(tx, w.ta, new Sensitive(phone), 'phone');
  if (index === null) throw new Error('FIXTURE_NO_BLIND_INDEX');
  return Buffer.from(index, 'hex');
}

type Cells = [
  code: string,
  name: string,
  phone?: string,
  address?: string,
  birth?: string,
  gender?: string,
];
const file = (rows: Cells[]) =>
  workbook(
    CUSTOMER_MATCH_HEADERS,
    rows.map((r) => CUSTOMER_MATCH_HEADERS.map((_, i) => r[i] ?? '')),
  );
async function preview(rows: Cells[], who: Who = 'owner'): Promise<CustomerMatchImport> {
  const reply = await call(who, 'POST', BASE, await file(rows));
  expect(reply.status, reply.text).toBe(201);
  return customerMatchImportSchema.parse(JSON.parse(reply.text));
}
const context = (over: Partial<Runner> = {}): Runner => ({
  tenantId: w.ta,
  jobId: uuidv7(),
  finalAttempt: false,
  inTenant: (fn) => withTenant(w.ta, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
  ...over,
});
const run = (id: string, over?: Partial<Runner>) => job.run({ importId: id }, context(over));
async function confirm(id: string) {
  const reply = await call('owner', 'POST', `${BASE}/${id}/confirm`);
  expect(reply.status, reply.text).toBe(202);
}
async function status(id: string) {
  const reply = await call('owner', 'GET', `${BASE}/${id}`);
  expect(reply.status, reply.text).toBe(200);
  return customerMatchImportSchema.parse(JSON.parse(reply.text));
}
async function list(id: string, query: string, who: Who = 'owner'): Promise<CustomerMatchRow[]> {
  const reply = await call(who, 'GET', `${BASE}/${id}/rows?${query}`);
  expect(reply.status, reply.text).toBe(200);
  return customerMatchRowsSchema.parse(JSON.parse(reply.text)).items;
}
const customer = async (id: string) =>
  (
    await q<Record<string, unknown>>(sql`SELECT full_name, customer_code, address, gender, version,
        to_char(birth_date, 'YYYY-MM-DD') AS birth_date, nickname, source,
        (SELECT array_agg(value) FROM customer_identities
          WHERE customer_id = c.id AND kind = 'phone') AS phones
      FROM customers c WHERE id = ${id}`)
  )[0]!;
async function importer(grants: [Permission, 'all' | 'branch'][]): Promise<SignedIn> {
  const who = await signedIn(w.ta, 'Match importer');
  const roleId = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: w.ta, name: `Match ${roleId}` });
    for (const [permissionKey, scope] of grants)
      await tx.insert(rolePermissions).values({ tenantId: w.ta, roleId, permissionKey, scope });
    await tx.insert(userBranchRoles).values({
      tenantId: w.ta,
      userId: who.userId,
      roleId,
      branchId: grants.some(([, scope]) => scope === 'branch') ? w.B : null,
    });
  });
  await w.server.app.get(PermissionCache).invalidate(w.ta, [who.userId]);
  return who;
}

beforeAll(async () => {
  w = await buildProfileWorld(`customer-match-${uuidv7().slice(-8)}`);
  storage = w.server.app.get(ImportStorage);
  crypto = w.server.app.get(CryptoService);
  job = CUSTOMER_IMPORT_HANDLERS(storage, crypto)['customer.import']![1] as JobRunner;
  account = (
    await q<{ id: string }>(sql`SELECT channel_account_id AS id FROM customer_identities
      WHERE kind = 'zalo_uid' LIMIT 1`)
  )[0]!.id;
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});
// Yesterday's imports: the daily limits and the single running import never leak between tests.
afterEach(async () => {
  await asOwnerTenant(w.ta, (client) =>
    client.query(
      `UPDATE customer_imports SET created_at = created_at - interval '1 day',
         file_expires_at = file_expires_at - interval '1 day',
         confirmed_at = confirmed_at - interval '1 day',
         status = CASE WHEN status = 'running' THEN 'failed' ELSE status END,
         failure_code = CASE WHEN status = 'running' THEN 'test_cleanup' ELSE failure_code END,
         completed_at = CASE WHEN status = 'running' THEN now() ELSE completed_at END
       WHERE tenant_id = $1 AND created_at > now() - interval '1 day'`,
      [w.ta],
    ),
  );
});

describe('match import', () => {
  it('previews without a change, then fills only the empty fields', async () => {
    const byCode = await zaloCustomer('KH7001 Thu Trà');
    const stranger = await zaloCustomer('Mai 0355 700 002', { friend: false });
    const byName = await zaloCustomer('Phạm Quỳnh Dao');
    const full = await zaloCustomer('KH7004 Hoa', { fullName: 'Hoa cũ', phone: '+84355700099' });
    const made = await preview([
      ['KH7001', 'Nguyễn Thu Trà', '355700001', '12 Đường Thử', '01/02/1990', 'Nữ'],
      ['KH7002', 'Lê Mai', '0355700002'],
      ['KH7003', 'Phạm Quỳnh Dao', '0355700003'],
      ['KH7004', 'Trần Hoa', '0355700004'],
      ['KH7999', 'Không Có Ai', '0355700998'],
      ['', 'Thiếu Mã'],
    ]);
    expect(made).toMatchObject({
      status: 'previewed',
      rowCount: 6,
      matched: 4,
      applied: 0,
      unmatched: 2,
      matchedBy: { code_name: 2, phone_name: 1, unique_name: 1 },
      reasons: { not_found: 1, row_invalid: 1 },
    });
    expect(await customer(byCode)).toMatchObject({ full_name: null, version: 1, phones: null });
    const before = (await q<{ n: number }>(sql`SELECT count(*)::int AS n FROM customers`))[0]!.n;

    await confirm(made.id);
    await run(made.id);

    expect(await customer(byCode)).toEqual({
      full_name: 'Nguyễn Thu Trà',
      customer_code: 'KH7001',
      address: '12 Đường Thử',
      gender: 'female',
      birth_date: '1990-02-01',
      version: 2,
      nickname: 'KH7001 Thu Trà',
      source: 'zalo_sync',
      phones: ['+84355700001'],
    });
    expect(await customer(stranger)).toMatchObject({
      customer_code: 'KH7002',
      phones: ['+84355700002'],
    });
    expect(await customer(byName)).toMatchObject({
      customer_code: 'KH7003',
      full_name: 'Phạm Quỳnh Dao',
    });
    expect(await customer(full)).toMatchObject({ full_name: 'Hoa cũ', phones: ['+84355700099'] });
    expect((await q<{ n: number }>(sql`SELECT count(*)::int AS n FROM customers`))[0]!.n).toBe(
      before,
    );

    expect(await status(made.id)).toMatchObject({
      status: 'completed',
      processedRows: 6,
      applied: 4,
    });
    const matched = await list(made.id, 'outcome=matched');
    expect(matched.map((r) => [r.row, r.matchedBy, r.customer?.id])).toEqual([
      [2, 'code_name', byCode],
      [3, 'phone_name', stranger],
      [4, 'unique_name', byName],
      [5, 'code_name', full],
    ]);
    expect(matched[0]).toMatchObject({
      code: 'KH7001',
      name: 'Nguyễn Thu Trà',
      filled: ['customer_code', 'full_name', 'address', 'birth_date', 'gender', 'phone'],
      kept: [],
    });
    expect(matched[3]).toMatchObject({ filled: ['customer_code'], kept: ['full_name', 'phone'] });
    expect(await list(made.id, 'outcome=matched&matchedBy=unique_name')).toHaveLength(1);
    expect((await list(made.id, 'outcome=unmatched&reason=not_found')).map((r) => r.row)).toEqual([
      6,
    ]);
  });

  it('is idempotent and resumes after a crash without writing twice', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await zaloCustomer(`KH71${i}0 Lan`));
    const filler: Cells[] = Array.from({ length: 120 }, (_, i) => [`ZZ${3000 + i}`, `Vắng ${i}`]);
    const made = await preview([
      ['KH7100', 'Lan'],
      ...filler,
      ['KH7110', 'Lan'],
      ['KH7120', 'Lan'],
    ]);
    expect(made.matched).toBe(3);
    await confirm(made.id);
    let batches = 0;
    await expect(
      run(made.id, {
        inTenant: (fn) =>
          withTenant(w.ta, async (tx) => {
            const out = await fn(tx);
            // 1: the job's first look, 2: today, 3: the decision, 4: first batch, 5: second batch.
            if ((batches += 1) === 5) throw new Error('INJECTED');
            return out;
          }),
      }),
    ).rejects.toThrow('INJECTED');
    expect(await status(made.id)).toMatchObject({
      status: 'running',
      processedRows: 100,
      applied: 1,
    });
    await run(made.id);
    await run(made.id);
    expect(await status(made.id)).toMatchObject({ status: 'completed', applied: 3 });
    for (const id of ids) {
      expect(await customer(id)).toMatchObject({ version: 2, full_name: 'Lan' });
      expect(
        await q(
          sql`SELECT 1 FROM audit_logs WHERE action = 'customer.updated' AND object_id = ${id}`,
        ),
      ).toHaveLength(1);
    }
    expect(
      await q(sql`SELECT after FROM audit_logs
        WHERE action = 'customer.match_imported' AND object_id = ${made.id}`),
    ).toEqual([{ after: { status: 'completed', matched: 3, unmatched: 120 } }]);
  });

  it('reports customers that changed after the preview and never writes to them', async () => {
    const renamed = await zaloCustomer('Đỗ Kim Oanh');
    const merged = await zaloCustomer('KH7202 Yến');
    const keeper = await zaloCustomer('Người giữ');
    const made = await preview([
      ['KH7201', 'Đỗ Kim Oanh'],
      ['KH7202', 'Hải Yến'],
    ]);
    expect(made.matched).toBe(2);
    await q(sql`UPDATE customers SET customer_code = 'KH9999' WHERE id = ${renamed}`);
    await q(
      sql`UPDATE customers SET merged_into_id = ${keeper}, merged_at = now() WHERE id = ${merged}`,
    );
    await confirm(made.id);
    await run(made.id);
    expect(await status(made.id)).toMatchObject({ applied: 0, reasons: { changed: 2 } });
    expect(await customer(renamed)).toMatchObject({ customer_code: 'KH9999', full_name: null });
    expect(await customer(keeper)).toMatchObject({ customer_code: null, full_name: null });
  });

  const addPhone = (customerId: string, e164: string) =>
    withTenant(w.ta, async (tx) =>
      insertPhoneIdentity(tx, { customerId, e164, bidx: await bidxOf(tx, e164) }),
    );

  it('decides again when a phone changed hands after the run decided', async () => {
    const left = await zaloCustomer(null, { fullName: 'Vũ Thị Sương', phone: '+84355700601' });
    const taken = await zaloCustomer('KH7261 Hạnh');
    const other = await zaloCustomer('Người khác');
    const made = await preview([
      ['KH7260', 'Vũ Thị Sương', '0355700601', '1 Đường Thử'],
      ['KH7261', 'Lê Hạnh', '0355700602', '2 Đường Thử'],
    ]);
    expect(made.matched).toBe(2);
    await confirm(made.id);
    let calls = 0;
    await run(made.id, {
      inTenant: async (fn) => {
        const out = await withTenant(w.ta, fn);
        // 1: the job's first look, 2: today, 3: the decision; then staff change both phones.
        if ((calls += 1) === 3) {
          await q(
            sql`DELETE FROM customer_identities WHERE kind = 'phone' AND customer_id = ${left}`,
          );
          await addPhone(left, '+84355700603');
          await addPhone(other, '+84355700602');
        }
        return out;
      },
    });
    expect(await status(made.id)).toMatchObject({ applied: 0, reasons: { changed: 2 } });
    for (const id of [left, taken])
      expect(await customer(id)).toMatchObject({ customer_code: null, address: null });
  });

  it.each(['customer_app', 'booking'])(
    'never fills a customer who typed the name themselves (%s), also once merged',
    async (source) => {
      const name = source === 'booking' ? 'Tạ Thị Quế' : 'Tạ Thị Nhài';
      const self = await zaloCustomer(null, { fullName: name, source });
      expect(await preview([['KH7281', name]])).toMatchObject({
        matched: 0,
        reasons: { name_only: 1 },
      });
      const kept = await zaloCustomer(null, { fullName: name });
      await q(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now()
        WHERE id = ${self}`);
      expect(await preview([['KH7281', name]])).toMatchObject({
        matched: 0,
        reasons: { name_only: 1 },
      });
    },
  );

  it('cuts huge cells when it reads the file', async () => {
    const made = await preview([['+'.repeat(32_000), 'a '.repeat(16_000), 'x'.repeat(32_000)]]);
    expect(made).toMatchObject({ matched: 0, reasons: { row_invalid: 1 } });
    const started = performance.now();
    const reply = await call('owner', 'GET', `${BASE}/${made.id}/rows?outcome=unmatched`);
    expect(reply.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(1000); // masking 32,000 signs took 1 s a cell
    expect(JSON.parse(reply.text).items[0].name.length).toBeLessThanOrEqual(1000);
  });

  it('loads the same evidence for some customers as for all', async () => {
    const kept = await zaloCustomer('KH7271 Cúc', { phone: '+84355709701' });
    const merged = await zaloCustomer('KH7272 Cúc');
    await q(
      sql`UPDATE customers SET customer_code = 'KH7272', merged_into_id = ${kept}, merged_at = now() WHERE id = ${merged}`,
    );
    await withTenant(w.ta, async (tx) => {
      const all = await loadProfiles(tx);
      expect(await loadProfiles(tx, [kept, merged])).toEqual(all.filter((p) => p.id === kept));
      expect(all.find((p) => p.id === kept)).toMatchObject({
        aliases: ['KH7271 Cúc', 'KH7272 Cúc'],
        mergedCodes: ['KH7272'],
      });
    });
  });

  it('keeps a provisional customer provisional, and mergeable until something was filled', async () => {
    const id = await zaloCustomer('KH7251 Sen');
    await q(sql`UPDATE customers SET provisional = true WHERE id = ${id}`);
    const clean = () => withTenant(w.ta, (tx) => isCleanProvisional(tx, id));
    expect(await clean()).toBe(true);
    const made = await preview([['KH7251', 'Lê Sen']]);
    expect(made.matched).toBe(1);
    expect(await clean()).toBe(true); // a preview alone changes nothing
    await confirm(made.id);
    await run(made.id);
    // Not a new real customer: the "new customer" campaign skips provisional ones (spec §5).
    expect(await q(sql`SELECT provisional, customer_code FROM customers WHERE id = ${id}`)).toEqual(
      [{ provisional: true, customer_code: 'KH7251' }],
    );
    expect(await clean()).toBe(false); // it now holds the spa's data: staff decide a merge
  });

  it('never moves a phone of another customer', async () => {
    const owner = await zaloCustomer('Chủ số', { fullName: 'Vũ Chủ', phone: '+84355700301' });
    const other = await zaloCustomer('KH7301 Nhung');
    const made = await preview([['KH7301', 'Lý Nhung', '0355700301']]);
    expect(made).toMatchObject({ matched: 0, reasons: { code_phone_conflict: 1 } });
    expect(await customer(owner)).toMatchObject({ phones: ['+84355700301'] });
    expect(await customer(other)).toMatchObject({ phones: null });
  });

  it('stops when the importer lost customer.import', async () => {
    const who = await importer([['customer.import', 'all']]);
    const target = await zaloCustomer('KH7401 Thảo');
    const made = await preview([['KH7401', 'Thảo']], who);
    expect((await call(who, 'POST', `${BASE}/${made.id}/confirm`)).status).toBe(202);
    await asOwnerTenant(w.ta, (client) =>
      client.query('DELETE FROM user_branch_roles WHERE user_id = $1', [who.userId]),
    );
    await run(made.id);
    expect(
      await q(sql`SELECT status, failure_code FROM customer_imports WHERE id = ${made.id}`),
    ).toEqual([{ status: 'failed', failure_code: 'permission_revoked' }]);
    expect(await customer(target)).toMatchObject({ customer_code: null });
  });

  it('is limited to customer.import at all, its creator and its own spa', async () => {
    const made = await preview([['KH7501', 'Ai Đó']]);
    const paths = ['', '/rows?outcome=matched', '/rows/download?outcome=unmatched'];
    const all = await importer([['customer.import', 'all']]);
    const branch = await importer([['customer.import', 'branch']]);
    for (const path of paths) {
      const url = `${BASE}/${made.id}${path}`;
      expect((await call('owner', 'GET', url)).status, path).toBe(200);
      expect((await call('saleB', 'GET', url)).status, path).toBe(403);
      expect((await call(branch, 'GET', url)).status, path).toBe(403);
      expect((await call(all, 'GET', url)).status, path).toBe(404);
      expect((await call('ownerT2', 'GET', url)).status, path).toBe(404);
    }
    const body = await file([['KH1', 'Ai Đó']]);
    expect((await call('saleB', 'POST', BASE, body)).status).toBe(403);
    expect((await call(branch, 'POST', BASE, body)).status).toBe(403);
    for (const [who, code] of [
      ['saleB', 403],
      [all, 404],
      ['ownerT2', 404],
    ] as const)
      expect((await call(who, 'POST', `${BASE}/${made.id}/confirm`)).status).toBe(code);
    // The two kinds of import never answer for each other.
    expect((await call('owner', 'GET', `/customers/imports/${made.id}`)).status).toBe(404);
    expect((await call('owner', 'POST', `/customers/imports/${made.id}/confirm`)).status).toBe(404);
  });

  it('masks phones and hides customer names by permission', async () => {
    await zaloCustomer('KH7601 Vân 0355700601');
    const who = await importer([['customer.import', 'all']]);
    const seer = await importer([
      ['customer.import', 'all'],
      ['customer.view', 'all'],
    ]);
    const rows: Cells[] = [
      ['KH7601', 'Vân', '0355700601'],
      ['KH7602', 'Lạ 0355700602'],
    ];
    for (const [actor, name] of [
      [who, null],
      [seer, 'KH7601 Vân 03xx xxx 601'],
    ] as const) {
      const { id } = await preview(rows, actor);
      const matched = await call(actor, 'GET', `${BASE}/${id}/rows?outcome=matched`);
      expect(JSON.parse(matched.text).items[0].customer.name).toBe(name);
      const unmatched = await call(actor, 'GET', `${BASE}/${id}/rows?outcome=unmatched`);
      for (const text of [matched.text, unmatched.text]) expect(text).not.toMatch(/3557006/u);
      const reply = await call(actor, 'GET', `${BASE}/${id}/rows/download?outcome=matched`);
      const text = JSON.stringify(await sheetOf(reply.bytes, MATCHED_HEADERS));
      expect(text).toContain('KH7601');
      expect(text).not.toMatch(/355700601/u);
    }
  });

  it('downloads an unmatched list that can be uploaded again, formulas as text', async () => {
    const made = await preview([
      ['KH7701', '=cmd()', '355700701', '1 Phố Thử', '02/03/1991', 'Nam'],
    ]);
    const reply = await call('owner', 'GET', `${BASE}/${made.id}/rows/download?outcome=unmatched`);
    expect(reply.status).toBe(200);
    const headers = [...CUSTOMER_MATCH_HEADERS, CUSTOMER_MATCH_REASON_HEADER];
    expect((await sheetOf(reply.bytes, headers))[0]).toEqual([
      'KH7701',
      '=cmd()',
      '355700701',
      '1 Phố Thử',
      '02/03/1991',
      'Nam',
      'Không tìm thấy khách có mã, SĐT hoặc tên này',
    ]);
    const again = await call('owner', 'POST', BASE, reply.bytes);
    expect(again.status, again.text).toBe(201);
    expect(JSON.parse(again.text)).toMatchObject({ rowCount: 1, unmatched: 1 });
    expect(
      await q(sql`SELECT after FROM audit_logs
        WHERE action = 'customer.import_downloaded' AND object_id = ${made.id}`),
    ).toEqual([{ after: { outcome: 'unmatched', rowCount: 1 } }]);
  });

  it('pages 50 rows at a time and refuses a bad query', async () => {
    const made = await preview(
      Array.from({ length: 60 }, (_, i) => [`YY${4000 + i}`, `Vắng ${i}`]),
    );
    const url = `${BASE}/${made.id}/rows?outcome=unmatched`;
    const first = customerMatchRowsSchema.parse(JSON.parse((await call('owner', 'GET', url)).text));
    expect([first.items.length, first.nextCursor]).toEqual([50, 51]);
    const rest = await call('owner', 'GET', `${url}&cursor=51`);
    expect(JSON.parse(rest.text)).toMatchObject({ nextCursor: null });
    expect(JSON.parse(rest.text).items).toHaveLength(10);
    for (const bad of ['outcome=x', '', 'outcome=matched&cursor=a', 'outcome=matched&z=1'])
      expect((await call('owner', 'GET', `${BASE}/${made.id}/rows?${bad}`)).status, bad).toBe(400);
  });

  it('keeps the result but not the names once the file is purged', async () => {
    const target = await zaloCustomer('KH7801 Cúc');
    const made = await preview([['KH7801', 'Thử Ngọc Cúc', '0355700801']]);
    await confirm(made.id);
    await run(made.id);
    await asOwnerTenant(w.ta, (client) =>
      client.query(
        `UPDATE customer_imports SET created_at = now() - interval '2 hours',
           file_expires_at = now() - interval '1 second' WHERE id = $1`,
        [made.id],
      ),
    );
    const purge = createFilePurgeHandlers(storage)['customer.file_purge']![1] as JobRunner;
    await purge.run({ kind: 'import', id: made.id }, context());
    expect(await status(made.id)).toMatchObject({ fileAvailable: false, applied: 1 });
    expect(await list(made.id, 'outcome=matched')).toMatchObject([
      { row: 2, name: null, code: null, phoneMasked: null, customer: { id: target } },
    ]);
    const gone = await call('owner', 'GET', `${BASE}/${made.id}/rows/download?outcome=matched`);
    expect(gone.status).toBe(409);
  });

  it('leaves no name, phone, code or address in rows, audit, outbox or logs', async () => {
    const target = await zaloCustomer('KH7901 Tuyết');
    const secrets = ['Bí Mật Tuyết', '355700901', 'KH7901', '9 Ngõ Kín'];
    const made = await preview([['KH7901', 'Bí Mật Tuyết', '0355700901', '9 Ngõ Kín']]);
    await confirm(made.id);
    await run(made.id);
    expect((await status(made.id)).applied).toBe(1);
    await call('owner', 'GET', `${BASE}/${made.id}/rows/download?outcome=matched`);
    const stored = JSON.stringify([
      await q(sql`SELECT * FROM customer_import_rows WHERE import_id = ${made.id}`),
      await q(sql`SELECT * FROM customer_imports WHERE id = ${made.id}`),
      await q(sql`SELECT * FROM audit_logs WHERE object_id IN (${made.id}, ${target})`),
      await q(sql`SELECT payload FROM outbox_events WHERE payload::text LIKE ${`%${made.id}%`}`),
      w.logs,
    ]);
    for (const secret of secrets) expect(stored, secret).not.toContain(secret);
  });
});

const MATCHED_HEADERS = [
  'Dòng trong file',
  'Mã KH',
  'Họ tên',
  'SĐT',
  'Khách trên hệ thống',
  'Ghép theo',
  'Đã điền',
  'Giữ nguyên trên hệ thống',
  'Lưu ý',
];
const sheetOf = async (bytes: Uint8Array, headers: readonly string[]) =>
  (await readXlsx(bytes, { headers })).rows.map((r) => r.cells.map((c) => c.text));
