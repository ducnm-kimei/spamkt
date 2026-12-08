import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  contrastRatio,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
  type PortalSettingsBody,
} from '@spamkt/shared';
import { v7 as uuid } from 'uuid';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import type { Reply } from '../support/http.js';
import { portalWorld } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
beforeAll(async () => {
  f = await portalWorld();
});
afterAll(async () => {
  await f?.close();
});
const view = (r: Reply) => {
  expect(r.status, r.text).toBe(200);
  expect(r.headers['cache-control']).toBe('no-store');
  return portalSettingsViewSchema.parse(JSON.parse(r.text));
};
const problem = (r: Reply, status: number, code: string) => {
  expect(r.status, r.text).toBe(status);
  expect(JSON.parse(r.text)).toMatchObject({ code });
};
const body = async (): Promise<PortalSettingsBody> => {
  return portalSettingsBodySchema.strip().parse(view(await f.call('owner', 'GET')).settings);
};
const put = (b: unknown, actor: Parameters<typeof f.call>[0] = 'owner') =>
  f.call(actor, 'PUT', '/portal-settings', b);
const branchBody = { version: 0, published: true, publicPhone: null, zaloUrl: null, sortOrder: 0 };
const serviceBody = { version: 0, published: true, sortOrder: 0 };

it('reads scoped defaults without creating settings and rejects missing permissions or plan', async () => {
  const owner = view(await f.call('owner', 'GET'));
  expect(owner.settings).toMatchObject({
    version: 0,
    enabled: false,
    intro: null,
    showPrices: false,
    senderChannelAccountId: null,
    visitReminderText: null,
    consentTextVersion: null,
    termsVersion: null,
    clinicalDefaultPhotosVisible: true,
    clinicalDefaultNotesVisible: false,
    logoUrl: null,
    coverUrl: null,
  });
  expect(owner.branches.map((b) => b.branchId).sort()).toEqual([f.branchA, f.branchB].sort());
  for (const [actor, id] of [
    ['mgrA', f.branchA],
    ['mgrB', f.branchB],
  ] as const)
    expect(view(await f.call(actor, 'GET')).branches.map((b) => b.branchId)).toEqual([id]);
  expect((await f.snapshot()).settings).toEqual([]);
  for (const actor of ['sale', 'tech', 'doctor'] as const)
    problem(await f.call(actor, 'GET'), 403, 'PERMISSION_DENIED');
  problem(await f.call('ownerC', 'GET'), 403, 'PORTAL_DISABLED');
});

it('enforces permission, all scope and plan before body or record validation', async () => {
  const before = await f.snapshot();
  for (const raw of [
    [],
    {},
    { senderChannelAccountId: f.acctOk },
    { clinicalDefaultPhotosVisible: false },
    { clinicalDefaultNotesVisible: true },
  ])
    problem(await put(raw, 'mgrA'), 403, 'PERMISSION_DENIED');
  problem(await put({}, 'ownerC'), 403, 'PORTAL_DISABLED');
  for (const path of ['/portal-settings/branches/malformed', '/portal-settings/services/malformed'])
    problem(await f.call('ownerC', 'PUT', path, {}), 403, 'PORTAL_DISABLED');
  problem(
    await f.call('mgrA', 'PUT', `/portal-settings/services/${f.svc}`, {}),
    403,
    'PERMISSION_DENIED',
  );
  problem(await put({}), 400, 'BAD_REQUEST');
  expect(await f.snapshot()).toEqual(before);
});

it('saves tenant settings and audits only snake_case field codes', async () => {
  const result = view(
    await put({ ...(await body()), enabled: true, displayName: 'Portal public name' }),
  );
  expect(result.settings).toMatchObject({
    version: 1,
    enabled: true,
    displayName: 'Portal public name',
  });
  const audit = (await f.snapshot()).audit;
  expect(audit).toHaveLength(1);
  expect(audit[0]).toEqual({
    after: { target: 'tenant', targetId: f.ta, fields: ['display_name', 'enabled'] },
  });
  expect(JSON.stringify(audit)).not.toContain('Portal public name');
});

it('validates sender availability and tenant isolation, and allows the owner to select a sender', async () => {
  for (const [id, status, code] of [
    [f.acctDown, 422, 'PORTAL_SENDER_INVALID'],
    [f.acctB, 404, 'NOT_FOUND'],
    [uuid(), 404, 'NOT_FOUND'],
  ] as const) {
    const before = await f.snapshot();
    problem(await put({ ...(await body()), senderChannelAccountId: id }), status, code);
    expect(await f.snapshot()).toEqual(before);
  }
  expect(
    view(await put({ ...(await body()), senderChannelAccountId: f.acctOk })).settings
      .senderChannelAccountId,
  ).toBe(f.acctOk);
});

it('uses the shared 40-character contract for newly written consent and terms versions', async () => {
  const before = await f.snapshot();
  for (const field of ['termsVersion', 'consentTextVersion'])
    problem(await put({ ...(await body()), [field]: 'v'.repeat(41) }), 400, 'BAD_REQUEST');
  expect(await f.snapshot()).toEqual(before);
  expect(
    view(await put({ ...(await body()), termsVersion: 'v'.repeat(40), consentTextVersion: 'v1' }))
      .settings,
  ).toMatchObject({ termsVersion: 'v'.repeat(40), consentTextVersion: 'v1' });
});

it('blocks owner-only changes for custom all-scope roles but permits unchanged owner fields', async () => {
  await f.setPermissions('sale', [{ permission: 'portal.settings', scope: 'all' }]);
  for (const patch of [
    { senderChannelAccountId: null },
    { clinicalDefaultPhotosVisible: false },
    { clinicalDefaultNotesVisible: true },
    { termsVersion: 'v2' },
    { consentTextVersion: 'v2' },
  ]) {
    const before = await f.snapshot();
    problem(await put({ ...(await body()), ...patch }, 'sale'), 403, 'PERMISSION_DENIED');
    expect(await f.snapshot()).toEqual(before);
  }
  expect(
    view(await put({ ...(await body()), displayName: 'Custom public name' }, 'sale')).settings
      .displayName,
  ).toBe('Custom public name');
});

it('darkens colours to AA and reports the warning; unchanged and stale writes create no audit', async () => {
  const b = await body();
  const result = view(await put({ ...b, primaryColor: '#ffcc00' }));
  expect(result.settings.primaryColor).not.toBe('#ffcc00');
  expect(contrastRatio(result.settings.primaryColor, '#ffffff')).toBeGreaterThanOrEqual(4.5);
  expect(result.warnings).toEqual(['PRIMARY_COLOR_DARKENED']);
  const before = await f.snapshot();
  view(await put(await body()));
  expect(await f.snapshot()).toEqual(before);
  problem(await put(b), 409, 'VERSION_CONFLICT');
  expect(await f.snapshot()).toEqual(before);
});

it('rolls back the settings write when the transactional audit fails', async () => {
  const b = await body();
  const before = await f.snapshot();
  const mock = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('audit failure'));
  try {
    expect((await put({ ...b, intro: 'Must roll back' })).status).toBe(500);
  } finally {
    mock.mockRestore();
  }
  expect(await f.snapshot()).toEqual(before);
});

it('publishes only covered active branches, normalizes phones and checks versions', async () => {
  for (const target of [f.branchB, f.foreignBranch, f.archivedBranch, 'malformed'])
    problem(
      await f.call('mgrA', 'PUT', `/portal-settings/branches/${target}`, {}),
      404,
      'NOT_FOUND',
    );
  const path = `/portal-settings/branches/${f.branchA}`;
  problem(await f.call('mgrA', 'PUT', path, {}), 400, 'BAD_REQUEST');
  problem(
    await f.call('mgrA', 'PUT', path, { ...branchBody, publicPhone: 'abc' }),
    422,
    'INVALID_PHONE',
  );
  const result = view(
    await f.call('mgrA', 'PUT', path, { ...branchBody, publicPhone: '0901234567' }),
  );
  expect(result.branches).toEqual([
    expect.objectContaining({
      branchId: f.branchA,
      publicPhoneE164: '+84901234567',
      version: 1,
      published: true,
    }),
  ]);
  const before = await f.snapshot();
  view(
    await f.call('mgrA', 'PUT', path, { ...branchBody, version: 1, publicPhone: '+84901234567' }),
  );
  expect(await f.snapshot()).toEqual(before);
  problem(await f.call('mgrA', 'PUT', path, branchBody), 409, 'VERSION_CONFLICT');
  expect(await f.snapshot()).toEqual(before);
  expect(before.audit).toContainEqual({
    after: { target: 'branch', targetId: f.branchA, fields: ['public_phone_e164', 'published'] },
  });
});

it('publishes only explicitly supplied service descriptions, preserves omitted text and clears explicit null', async () => {
  for (const target of [f.svcArchived, f.foreignService, 'malformed'])
    problem(
      await f.call('owner', 'PUT', `/portal-settings/services/${target}`, {}),
      404,
      'NOT_FOUND',
    );
  const path = `/portal-settings/services/${f.svc}`;
  problem(await f.call('owner', 'PUT', path, {}), 400, 'BAD_REQUEST');
  const assertDescription = async (
    reply: Reply,
    version: number,
    publicDescription: string | null,
  ) => {
    const result = view(reply);
    expect(reply.text).not.toContain(f.description);
    expect(result.services.find((s) => s.serviceId === f.svc)).toMatchObject({
      version,
      published: true,
      publicDescription,
    });
    const { services } = await f.snapshot();
    expect(JSON.stringify(services)).not.toContain(f.description);
    expect(services.find((s) => s.service_id === f.svc)).toMatchObject({
      version,
      public_description: publicDescription,
    });
  };
  await assertDescription(await f.call('owner', 'PUT', path, serviceBody), 1, null);
  const before = await f.snapshot();
  view(await f.call('owner', 'PUT', path, { ...serviceBody, version: 1 }));
  expect(await f.snapshot()).toEqual(before);
  problem(await f.call('owner', 'PUT', path, serviceBody), 409, 'VERSION_CONFLICT');
  expect(await f.snapshot()).toEqual(before);
  expect(before.audit).toContainEqual({
    after: { target: 'service', targetId: f.svc, fields: ['published'] },
  });
  const publicDescription = 'Reviewed public service description';
  await assertDescription(
    await f.call('owner', 'PUT', path, { ...serviceBody, version: 1, publicDescription }),
    2,
    publicDescription,
  );
  await assertDescription(
    await f.call('owner', 'PUT', path, { ...serviceBody, version: 2, sortOrder: 1 }),
    3,
    publicDescription,
  );
  await assertDescription(
    await f.call('owner', 'PUT', path, {
      ...serviceBody,
      version: 3,
      sortOrder: 1,
      publicDescription: null,
    }),
    4,
    null,
  );
});

it('invalidates revoked permissions and ignores client tenant hints on host A', async () => {
  const grant = await f.setPermissions('sale', [{ permission: 'portal.settings', scope: 'all' }]);
  view(await f.call('sale', 'GET'));
  await grant.revoke();
  problem(await f.call('sale', 'GET'), 403, 'PERMISSION_DENIED');
  const result = view(
    await f.call('owner', 'GET', `/portal-settings?spaId=${f.tb}`, undefined, {
      'x-tenant-id': f.tb,
    }),
  );
  expect(result.branches.map((b) => b.branchId).sort()).toEqual([f.branchA, f.branchB].sort());
  expect(view(await f.call('ownerB', 'GET')).settings.version).toBe(0);
});
