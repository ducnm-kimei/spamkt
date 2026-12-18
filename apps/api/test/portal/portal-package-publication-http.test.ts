import { portalSettingsViewSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { Reply } from '../support/http.js';
import { portalWorld } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
const pkg = uuid();
const pkgArchived = uuid();
const pkgForeign = uuid();
const pkgBlocked = uuid();
const description = 'Internal package description';
const path = (id: string) => `/portal-settings/packages/${id}`;
const packageBody = { version: 0, published: true, sortOrder: 0 };

const view = (r: Reply) => {
  expect(r.status, r.text).toBe(200);
  expect(r.headers['cache-control']).toBe('no-store');
  return portalSettingsViewSchema.parse(JSON.parse(r.text));
};
const problem = (r: Reply, status: number, code: string) => {
  expect(r.status, r.text).toBe(status);
  expect(JSON.parse(r.text)).toMatchObject({ code });
};
const rows = (tenant: string) =>
  withTenant(tenant, async (tx) => ({
    packages: (await tx.execute(sql`SELECT * FROM portal_packages ORDER BY package_id`)).rows,
    audit: (
      await tx.execute(
        sql`SELECT after FROM audit_logs WHERE action = 'portal.settings_changed' AND after->>'target' = 'package' ORDER BY created_at, id`,
      )
    ).rows,
  }));
const seedPackage = async (
  tx: Parameters<Parameters<typeof withTenant>[1]>[0],
  tenant: string,
  creator: string,
  id: string,
  name: string,
  status: 'active' | 'archived',
  services: string[],
) => {
  await tx.execute(sql`INSERT INTO service_packages (id, tenant_id, name, description, created_by, updated_by)
    VALUES (${id}::uuid, ${tenant}::uuid, ${name}, ${description}, ${creator}::uuid, ${creator}::uuid)`);
  for (const serviceId of services)
    await tx.execute(sql`INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${uuid()}::uuid, ${tenant}::uuid, ${id}::uuid, ${serviceId}::uuid, 3)`);
  if (status === 'archived')
    await tx.execute(
      sql`UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id = ${id}::uuid`,
    );
};

beforeAll(async () => {
  f = await portalWorld();
  const blockedService = uuid();
  const owner = f.actors.owner.userId;
  await withTenant(f.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${blockedService}::uuid, ${f.ta}::uuid, 'Soon archived service', 30, 0)`);
    await seedPackage(tx, f.ta, owner, pkg, 'Package one', 'active', [f.svc]);
    await seedPackage(tx, f.ta, owner, pkgArchived, 'Package archived', 'archived', [f.svc]);
    await seedPackage(tx, f.ta, owner, pkgBlocked, 'Package blocked', 'active', [
      f.svc,
      blockedService,
    ]);
    await tx.execute(
      sql`UPDATE services SET status = 'archived', archived_at = now() WHERE id = ${blockedService}::uuid`,
    );
  });
  await withTenant(f.tb, (tx) =>
    seedPackage(tx, f.tb, f.actors.ownerB.userId, pkgForeign, 'Foreign package', 'active', [
      f.foreignService,
    ]),
  );
});

afterAll(async () => {
  await f?.close();
});

it('checks authentication, permission, all scope and plan before the body', async () => {
  const before = await rows(f.ta);
  expect((await f.call('owner', 'PUT', path(pkg), {}, { authorization: '' })).status).toBe(401);
  problem(await f.call('sale', 'PUT', path(pkg), {}), 403, 'PERMISSION_DENIED');
  problem(await f.call('mgrA', 'PUT', path(pkg), {}), 403, 'PERMISSION_DENIED');
  problem(await f.call('ownerC', 'PUT', path('malformed'), {}), 403, 'PORTAL_DISABLED');
  expect(await rows(f.ta)).toEqual(before);
});

it('answers unknown, archived, foreign and malformed ids with the same 404', async () => {
  for (const target of [uuid(), pkgArchived, pkgForeign, 'malformed'])
    problem(await f.call('owner', 'PUT', path(target), packageBody), 404, 'NOT_FOUND');
});

it('lists active packages with item counts and the archived-service block', async () => {
  const { packages } = view(await f.call('owner', 'GET'));
  expect(packages.map((p) => p.packageId).sort()).toEqual([pkg, pkgBlocked].sort());
  expect(packages.find((p) => p.packageId === pkg)).toMatchObject({
    itemCount: 1,
    blockedByArchivedService: false,
    version: 0,
    published: false,
  });
  expect(packages.find((p) => p.packageId === pkgBlocked)).toMatchObject({
    itemCount: 2,
    blockedByArchivedService: true,
  });
  expect(JSON.stringify(packages)).not.toContain(description);
  const blocked = view(await f.call('owner', 'PUT', path(pkgBlocked), packageBody));
  expect(blocked.packages.find((p) => p.packageId === pkgBlocked)).toMatchObject({
    version: 1,
    published: true,
    blockedByArchivedService: true,
  });
});

it('validates the body, versions, no-op saves, description handling and audit', async () => {
  problem(await f.call('owner', 'PUT', path(pkg), {}), 400, 'BAD_REQUEST');
  problem(
    await f.call('owner', 'PUT', path(pkg), { ...packageBody, version: 7 }),
    409,
    'VERSION_CONFLICT',
  );
  const first = view(await f.call('owner', 'PUT', path(pkg), packageBody));
  expect(first.packages.find((p) => p.packageId === pkg)).toMatchObject({
    version: 1,
    published: true,
    publicDescription: null,
  });
  const before = await rows(f.ta);
  view(await f.call('owner', 'PUT', path(pkg), { ...packageBody, version: 1 }));
  expect(await rows(f.ta)).toEqual(before);
  problem(await f.call('owner', 'PUT', path(pkg), packageBody), 409, 'VERSION_CONFLICT');
  expect(before.audit).toContainEqual({
    after: { target: 'package', targetId: pkg, fields: ['published'] },
  });
  const text = 'Reviewed public package description';
  const set = view(
    await f.call('owner', 'PUT', path(pkg), {
      ...packageBody,
      version: 1,
      publicDescription: text,
    }),
  );
  expect(set.packages.find((p) => p.packageId === pkg)?.publicDescription).toBe(text);
  const kept = view(
    await f.call('owner', 'PUT', path(pkg), { ...packageBody, version: 2, sortOrder: 1 }),
  );
  expect(kept.packages.find((p) => p.packageId === pkg)).toMatchObject({
    version: 3,
    publicDescription: text,
  });
  const cleared = view(
    await f.call('owner', 'PUT', path(pkg), {
      ...packageBody,
      version: 3,
      sortOrder: 1,
      publicDescription: null,
    }),
  );
  expect(cleared.packages.find((p) => p.packageId === pkg)?.publicDescription).toBeNull();
  const { audit } = await rows(f.ta);
  expect(JSON.stringify(audit)).not.toContain(text);
  expect(audit).toContainEqual({
    after: { target: 'package', targetId: pkg, fields: ['sort_order'] },
  });
});

it('rolls the save back when the audit write fails', async () => {
  const before = await rows(f.ta);
  const current = view(await f.call('owner', 'GET')).packages.find(
    (p) => p.packageId === pkgBlocked,
  )!;
  const mock = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('audit failure'));
  try {
    const reply = await f.call('owner', 'PUT', path(pkgBlocked), {
      version: current.version,
      published: false,
      sortOrder: 4,
    });
    expect(reply.status).toBe(500);
  } finally {
    mock.mockRestore();
  }
  expect(await rows(f.ta)).toEqual(before);
});
