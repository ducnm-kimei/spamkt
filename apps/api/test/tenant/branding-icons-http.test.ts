// S23-01b: the icon set follows the logo. Attach renders and stores the set before the commit, one
// logo has exactly one set, replace/remove delete the old logo and set, a sweep removes unreferenced
// objects, and the RBAC of the logo routes is unchanged. Against the Compose MinIO + Postgres.
import 'reflect-metadata';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { createLogger } from '@spamkt/logger';
import { tenantProfileResponseSchema } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { rolePermissions, roles, tenants, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { BrandIconService, SWEEP_GRACE_MS } from '../../src/modules/tenant/brand-icon.service.js';
import { BrandingService } from '../../src/modules/tenant/branding.service.js';
import { TenantService } from '../../src/modules/tenant/tenant.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { BRAND_ICON_NAMES, BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import {
  keys,
  OLD,
  putObject,
  putUploadObject,
  realImage,
  removeObject,
} from '../support/branding-fixture.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  config as sharedConfig,
  json,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const live = process.env.STORAGE_ENDPOINT === undefined ? describe.skip : describe;
const config = sharedConfig;
const HOST_A = 'icons-a.spa.localhost';
const HOST_B = 'icons-b.spa.localhost';
const NO_VERSION = 'ffffffffffffffffffff';
type Who = Awaited<ReturnType<typeof signedIn>>;
let app: Awaited<ReturnType<typeof createApp>>;
let port = 0;
let tenantA = '';
let tenantB = '';
let owner: Who;
let manager: Who;
let sale: Who;
let technician: Who;
let custom: Who;
let ownerB: Who;
let storage: BrandingStorage;
let icons: BrandIconService;
let blue: Buffer;
let green: Buffer;
let white: Buffer;

const call = (method: string, path: string, token?: string, body?: unknown, host = HOST_A) =>
  send(port, method, `${host}:${port}`, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const confirm = (key: string, token = owner.token, host = HOST_A) =>
  call('POST', '/tenant/logo', token, { key }, host);
const attach = async (bytes: Uint8Array, token = owner.token) =>
  confirm(await putUploadObject(config, storage, tenantA, bytes), token);
const settings = (tid: string) =>
  withTenant(tid, async (tx) => {
    const [r] = await tx.select({ s: tenants.settings }).from(tenants).where(eq(tenants.id, tid));
    return r?.s as Record<string, unknown>;
  });
const audits = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT after::text AS j FROM audit_logs WHERE action = 'tenant.settings_changed' ORDER BY created_at, id`,
    );
    return (r.rows as { j: string }[]).map((x) => x.j);
  });
const iconKeysOf = (tid: string, version: string) =>
  BRAND_ICON_NAMES.map((name) => `tenants/${tid}/branding/icons/${version}/${name}.png`);
/** Exactly the stored logo and the five icons of the stored version. */
const expectedKeys = async (tid: string) => {
  const s = await settings(tid);
  return [s.logoKey as string, ...iconKeysOf(tid, s.logoIconVersion as string)].sort();
};
const setIconVersion = (tid: string, version: string) =>
  withTenant(tid, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = jsonb_set(settings, '{logoIconVersion}', to_jsonb(${version}::text))`,
    ),
  );
/** A BrandingService over a given store and audit writer, wired as the Nest module does. */
const serviceOver = (store: BrandingStorage, audit: AuditWriter) =>
  new BrandingService(
    store,
    new TenantService(config, {} as never, {} as never, store, {} as never),
    audit,
    new BrandIconService(store),
  );
const actor = () => ({ tenantId: tenantA, userId: owner.userId });

beforeAll(async () => {
  blue = await realImage(600, 600, [31, 104, 188]);
  green = await realImage(600, 600, [20, 160, 80]);
  white = await realImage(600, 600, [255, 255, 255]);
  tenantA = await createTestTenant('Spa icons A');
  tenantB = await createTestTenant('Spa icons B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  owner = await signedIn(tenantA, 'Chu');
  manager = await signedIn(tenantA, 'Quan ly');
  sale = await signedIn(tenantA, 'Sale');
  technician = await signedIn(tenantA, 'KTV');
  custom = await signedIn(tenantA, 'Vai tro rieng');
  ownerB = await signedIn(tenantB, 'Chu B');
  for (const [tid, who, role] of [
    [tenantA, owner, 'owner'],
    [tenantA, manager, 'manager'],
    [tenantA, sale, 'sale'],
    [tenantA, technician, 'technician'],
    [tenantB, ownerB, 'owner'],
  ] as const) {
    await withTenant(tid, async (tx) => {
      const ids = await seedSystemRoles(tx, tid);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tid, userId: who.userId, branchId: null, roleId: ids[role] });
    });
  }
  await withTenant(tenantA, async (tx) => {
    const roleId = uuidv7();
    await tx.insert(roles).values({ id: roleId, tenantId: tenantA, name: `Settings ${roleId}` });
    await tx.insert(rolePermissions).values({
      tenantId: tenantA,
      roleId,
      permissionKey: 'tenant.settings',
      scope: 'all',
    });
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantA, userId: custom.userId, branchId: null, roleId });
  });
  const resolver = {
    resolve: async (req: IncomingMessage) => {
      const id = { [HOST_A]: tenantA, [HOST_B]: tenantB }[(req.headers.host ?? '').split(':')[0]!];
      if (id === undefined) throw new Error('unknown host in test');
      return id;
    },
  };
  app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: resolver,
  });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  storage = new BrandingStorage(config);
  icons = new BrandIconService(storage);
});
afterAll(async () => {
  await app?.close();
  await closeDatabase();
});
// Each case starts with no logo, no brand colour and an empty branding prefix in both tenants.
beforeEach(async () => {
  if (process.env.STORAGE_ENDPOINT === undefined) return;
  await call('DELETE', '/tenant/logo', owner.token);
  await call('DELETE', '/tenant/logo', ownerB.token, undefined, HOST_B);
  for (const tid of [tenantA, tenantB]) {
    await withTenant(tid, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = settings - 'brandColor'`),
    );
    await icons.sweep(tid, OLD());
  }
});

live('attach renders the icon set', () => {
  it('attach 1: one logo and five icons under ONE version; nothing leaks to the client; audit is the logo key only', async () => {
    const before = (await audits(tenantA)).length;
    const reply = await attach(blue);
    expect(reply.status).toBe(200);
    const body = tenantProfileResponseSchema.parse(json(reply.text));
    expect(body.warnings).toEqual([]);
    const stored = await settings(tenantA);
    const version = stored.logoIconVersion as string;
    expect(version).toMatch(/^[0-9a-f]{20}$/);
    expect(await keys(storage, tenantA)).toEqual(await expectedKeys(tenantA));
    expect((await keys(storage, tenantA)).filter((k) => k.includes('/icons/'))).toHaveLength(5);
    expect(reply.text).not.toContain(version);
    expect(reply.text).not.toContain('icons/');
    expect(JSON.stringify(Object.keys(json(reply.text)))).not.toMatch(/key|version/i);
    const rows = await audits(tenantA);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toBe('{"settingKeys": ["logo"]}');
  });

  it('attach 2 replaces the logo and its set: no object of the first run is left, the version changes', async () => {
    expect((await attach(blue)).status).toBe(200);
    const first = await settings(tenantA);
    const firstKeys = await keys(storage, tenantA);
    expect((await attach(green)).status).toBe(200);
    const second = await settings(tenantA);
    expect(second.logoIconVersion).not.toBe(first.logoIconVersion);
    const secondKeys = await keys(storage, tenantA);
    expect(secondKeys.filter((k) => firstKeys.includes(k))).toEqual([]);
    expect(secondKeys).toEqual(await expectedKeys(tenantA));
  });

  it('quality warnings come back on the attach response', async () => {
    const small = await attach(await realImage(300, 200, [31, 104, 188]));
    expect(small.status).toBe(200);
    expect(tenantProfileResponseSchema.parse(json(small.text)).warnings).toEqual([
      'LOGO_TOO_SMALL',
      'LOGO_NOT_SQUARE',
    ]);
    const plain = await attach(white);
    expect(plain.status).toBe(200);
    expect(tenantProfileResponseSchema.parse(json(plain.text)).warnings).toContain(
      'LOGO_LOW_CONTRAST',
    );
  });

  it.each([
    [
      'a corrupt png',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(64).fill(7)]),
    ],
    ['html declared as png', Buffer.from('<html><script>alert(1)</script></html>')],
    ['a 5000x100 png', undefined],
  ])('%s: 400 LOGO_INVALID, upload and copy gone, old logo and set intact', async (_name, junk) => {
    expect((await attach(blue)).status).toBe(200);
    const stored = await settings(tenantA);
    const before = await keys(storage, tenantA);
    const rows = (await audits(tenantA)).length;
    const key = await putUploadObject(
      config,
      storage,
      tenantA,
      junk ?? (await realImage(5000, 100, [31, 104, 188])),
    );
    expect(codeOf(await confirm(key))).toBe('400 LOGO_INVALID');
    expect(await storage.headLogo(tenantA, key)).toBeUndefined();
    expect(await keys(storage, tenantA)).toEqual(before);
    expect(await settings(tenantA)).toEqual(stored);
    expect(await audits(tenantA)).toHaveLength(rows);
  });
});

live('failures keep the old state', () => {
  it('the store fails the 3rd icon PUT: 503, settings and old set intact, the sweep leaves old logo + old set only', async () => {
    expect((await attach(blue)).status).toBe(200);
    const stored = await settings(tenantA);
    const old = await expectedKeys(tenantA);
    let puts = 0;
    class FailingStore extends BrandingStorage {
      override async putIconObject(tenantId: string, key: string, bytes: Uint8Array) {
        puts += 1;
        if (puts === 3) throw new AppException(503, 'STORAGE_UNAVAILABLE');
        return super.putIconObject(tenantId, key, bytes);
      }
    }
    const failing = new FailingStore(config);
    const upload = await putUploadObject(config, storage, tenantA, green);
    const error = await serviceOver(failing, new AuditWriter())
      .associate(actor(), upload)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(503);
    expect(await settings(tenantA)).toEqual(stored);
    expect(await keys(storage, tenantA)).toEqual(expect.arrayContaining(old));
    await icons.sweep(tenantA, OLD());
    expect(await keys(storage, tenantA)).toEqual(old);
  });

  it('a failing audit rolls back: settings unchanged, new copy and set deleted, upload kept, old set intact', async () => {
    expect((await attach(blue)).status).toBe(200);
    const stored = await settings(tenantA);
    const old = await expectedKeys(tenantA);
    const upload = await putUploadObject(config, storage, tenantA, green);
    const failing = serviceOver(storage, {
      record: () => Promise.reject(new Error('audit down')),
    } as unknown as AuditWriter);
    await expect(failing.associate(actor(), upload)).rejects.toThrow('audit down');
    expect(await settings(tenantA)).toEqual(stored);
    expect(await keys(storage, tenantA)).toEqual([...old, upload].sort());
  });
});

live('remove and sweep', () => {
  it('remove twice: nothing left, the version key gone, the second call is 200 and writes no audit row', async () => {
    expect((await attach(blue)).status).toBe(200);
    const before = (await audits(tenantA)).length;
    expect((await call('DELETE', '/tenant/logo', owner.token)).status).toBe(200);
    expect(await keys(storage, tenantA)).toEqual([]);
    expect((await settings(tenantA)).logoIconVersion).toBeUndefined();
    expect(await audits(tenantA)).toHaveLength(before + 1);
    expect((await call('DELETE', '/tenant/logo', owner.token)).status).toBe(200);
    expect(await audits(tenantA)).toHaveLength(before + 1);
  });

  it('sweep removes unreferenced objects older than the grace, only of its own tenant, never an unknown key', async () => {
    const orphanA = storage.newLogoKey(tenantA);
    const orphanB = storage.newLogoKey(tenantB);
    const unknown = `tenants/${tenantA}/branding/notes.txt`;
    for (const key of [orphanA, orphanB, unknown]) await putObject(config, storage, key, blue);
    try {
      await icons.sweep(tenantA); // the default grace keeps objects that are only seconds old
      expect(await keys(storage, tenantA)).toEqual([orphanA, unknown].sort());
      expect(SWEEP_GRACE_MS).toBe(15 * 60 * 1000);
      await icons.sweep(tenantA, OLD());
      expect(await keys(storage, tenantA)).toEqual([unknown]);
      expect(await keys(storage, tenantB)).toEqual([orphanB]);
    } finally {
      await removeObject(config, unknown); // the app never deletes a key of an unknown shape
    }
  });

  it('two attaches at once: both 200, one logo and one set remain and match the settings', async () => {
    const [a, b] = await Promise.all([attach(blue), attach(green)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    await icons.sweep(tenantA, OLD());
    expect(await keys(storage, tenantA)).toEqual(await expectedKeys(tenantA));
  });
});

live('refresh is compare-and-set', () => {
  it('settings changed mid-way: the stored version stays, the refresh deletes its own set and does not throw', async () => {
    expect((await attach(white)).status).toBe(200);
    await withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = jsonb_set(settings, '{brandColor}', '"#1f68bc"')`,
      ),
    );
    class Racing extends BrandingStorage {
      override async putIconSet(
        tenantId: string,
        version: string,
        files: Parameters<BrandingStorage['putIconSet']>[2],
      ) {
        await super.putIconSet(tenantId, version, files);
        await setIconVersion(tenantId, NO_VERSION);
      }
    }
    const before = await keys(storage, tenantA);
    await new BrandIconService(new Racing(config)).refresh(tenantA);
    expect((await settings(tenantA)).logoIconVersion).toBe(NO_VERSION);
    // the set it wrote is gone again: only the original objects remain
    expect(await keys(storage, tenantA)).toEqual(before);
  });

  it('a throwing putIconSet: refresh resolves and the state is intact', async () => {
    expect((await attach(white)).status).toBe(200);
    await withTenant(tenantA, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = jsonb_set(settings, '{brandColor}', '"#1f68bc"')`,
      ),
    );
    class Broken extends BrandingStorage {
      override async putIconSet(): Promise<void> {
        throw new Error('store down');
      }
    }
    const stored = await settings(tenantA);
    const before = await keys(storage, tenantA);
    await expect(
      new BrandIconService(new Broken(config)).refresh(tenantA),
    ).resolves.toBeUndefined();
    expect(await settings(tenantA)).toEqual(stored);
    expect(await keys(storage, tenantA)).toEqual(before);
  });
});

live('authorization and isolation', () => {
  it('owner and a custom tenant.settings:all role may attach and remove; manager, sale, technician get 403 and nothing changes', async () => {
    expect((await attach(blue)).status).toBe(200);
    const before = await keys(storage, tenantA);
    const stored = await settings(tenantA);
    const rows = (await audits(tenantA)).length;
    const probe = await putUploadObject(config, storage, tenantA, green);
    for (const who of [manager, sale, technician]) {
      expect(codeOf(await confirm(probe, who.token))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await call('DELETE', '/tenant/logo', who.token))).toBe('403 PERMISSION_DENIED');
    }
    expect(await keys(storage, tenantA)).toEqual([...before, probe].sort());
    expect(await settings(tenantA)).toEqual(stored);
    expect(await audits(tenantA)).toHaveLength(rows);
    await storage.deleteLogo(tenantA, probe);

    expect((await attach(green, custom.token)).status).toBe(200);
    expect(await keys(storage, tenantA)).toEqual(await expectedKeys(tenantA));
    expect((await call('DELETE', '/tenant/logo', custom.token)).status).toBe(200);
    expect(await keys(storage, tenantA)).toEqual([]);
  });

  it("another tenant: its token on this host is 401; A's upload key through B's owner is 400 and touches nothing of A", async () => {
    expect(
      (await call('POST', '/tenant/logo-upload', ownerB.token, { contentType: 'image/png' }))
        .status,
    ).toBe(401);
    const foreign = await putUploadObject(config, storage, tenantA, blue);
    expect(codeOf(await confirm(foreign, ownerB.token, HOST_B))).toBe('400 LOGO_INVALID');
    expect(await keys(storage, tenantB)).toEqual([]);
    expect(await storage.headLogo(tenantA, foreign)).toBeDefined();
  });
});
