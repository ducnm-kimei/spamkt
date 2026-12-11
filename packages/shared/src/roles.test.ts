// Roles contracts (S1-14a): strict shapes, name rules, duplicate/systemOnly/scope grant rejection,
// create/clone semantics, mandatory version, catalogue parity.
import { describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  PERMISSION_CATALOGUE,
  ROLE_ERROR_CODES,
  ROLE_NAME_MAX_LENGTH,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  errorCodeSchema,
  permissionCatalogueResponse,
  permissionCatalogueResponseSchema,
  roleCreateRequestSchema,
  roleListQuerySchema,
  roleListResponseSchema,
  roleSchema,
  roleUpdateRequestSchema,
} from './index.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const grant = { permission: 'chat.view', scope: 'branch' };
const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

describe('error codes', () => {
  it('are valid stable codes', () => {
    for (const c of Object.values(ROLE_ERROR_CODES))
      expect(errorCodeSchema.safeParse(c).success).toBe(true);
  });
});

describe('roleCreateRequestSchema', () => {
  it('normalizes the name and lower-cases the source id', () => {
    const r = roleCreateRequestSchema.parse({
      name: '  Lễ tân  ',
      basedOnRoleId: '0190ABCD-0000-7000-8000-00000000000A',
    });
    expect(r.name).toBe('Lễ tân');
    expect(r.basedOnRoleId).toBe('0190abcd-0000-7000-8000-00000000000a');
  });

  it('needs grants unless cloning; an empty list is explicit', () => {
    expect(ok(roleCreateRequestSchema, { name: 'A' })).toBe(false);
    expect(ok(roleCreateRequestSchema, { name: 'A', grants: [] })).toBe(true);
    expect(ok(roleCreateRequestSchema, { name: 'A', basedOnRoleId: id(1) })).toBe(true);
    expect(ok(roleCreateRequestSchema, { name: 'A', basedOnRoleId: id(1), grants: [grant] })).toBe(
      true,
    );
  });

  it('rejects bad names', () => {
    for (const name of ['', '   ', 'a\nb', 'a​b', '‮abc', 'x'.repeat(ROLE_NAME_MAX_LENGTH + 1)])
      expect(ok(roleCreateRequestSchema, { name, grants: [] }), JSON.stringify(name)).toBe(false);
    expect(
      ok(roleCreateRequestSchema, { name: 'x'.repeat(ROLE_NAME_MAX_LENGTH), grants: [] }),
    ).toBe(true);
  });

  it('rejects server-owned fields', () => {
    for (const extra of [
      { tenantId: id(2) },
      { createdBy: id(2) },
      { systemKey: 'owner' },
      { isSystem: true },
      { id: id(2) },
    ])
      expect(ok(roleCreateRequestSchema, { name: 'A', grants: [], ...extra })).toBe(false);
  });

  it('rejects duplicate, owner-only, unknown and out-of-scope grants', () => {
    const bad = [
      [grant, { ...grant, scope: 'all' }],
      [{ permission: 'channel.connect', scope: 'all' }],
      [{ permission: 'nope.view', scope: 'all' }],
      [{ permission: 'inventory.*', scope: 'all' }],
      [{ permission: 'tenant.settings', scope: 'branch' }],
      [{ ...grant, extra: 1 }],
    ];
    for (const grants of bad)
      expect(ok(roleCreateRequestSchema, { name: 'A', grants })).toBe(false);
  });

  it('bounds grants by the catalogue size', () => {
    const many = Array.from({ length: PERMISSIONS.length + 1 }, () => grant);
    expect(ok(roleCreateRequestSchema, { name: 'A', grants: many })).toBe(false);
  });
});

describe('roleUpdateRequestSchema', () => {
  it('requires a positive version and one editable field', () => {
    expect(ok(roleUpdateRequestSchema, { name: 'B' })).toBe(false);
    expect(ok(roleUpdateRequestSchema, { version: 1 })).toBe(false);
    expect(ok(roleUpdateRequestSchema, { version: 0, name: 'B' })).toBe(false);
    expect(ok(roleUpdateRequestSchema, { version: 1.5, name: 'B' })).toBe(false);
    expect(ok(roleUpdateRequestSchema, { version: 2 ** 31, name: 'B' })).toBe(false);
    expect(ok(roleUpdateRequestSchema, { version: 1, name: 'B' })).toBe(true);
    expect(ok(roleUpdateRequestSchema, { version: 1, grants: [] })).toBe(true);
  });

  it('is strict and applies the same grant rules', () => {
    expect(ok(roleUpdateRequestSchema, { version: 1, name: 'B', systemKey: null })).toBe(false);
    expect(ok(roleUpdateRequestSchema, { version: 1, grants: [grant, grant] })).toBe(false);
    expect(
      ok(roleUpdateRequestSchema, {
        version: 1,
        grants: [{ permission: 'channel.connect', scope: 'all' }],
      }),
    ).toBe(false);
  });
});

describe('list query and responses', () => {
  it('bounds the page and lower-cases the cursor', () => {
    expect(roleListQuerySchema.parse({}).limit).toBe(PAGE_LIMIT_DEFAULT);
    expect(roleListQuerySchema.parse({ limit: '25' }).limit).toBe(25);
    expect(ok(roleListQuerySchema, { limit: String(PAGE_LIMIT_MAX + 1) })).toBe(false);
    expect(ok(roleListQuerySchema, { limit: '2.5e1' })).toBe(false);
    expect(roleListQuerySchema.parse({ cursor: id(7).toUpperCase() }).cursor).toBe(id(7));
    expect(roleListQuerySchema.parse({ cursor: id(7) }).cursor).toBe(id(7));
    expect(ok(roleListQuerySchema, { cursor: 'x' })).toBe(false);
    expect(ok(roleListQuerySchema, { q: 'x' })).toBe(false);
  });

  it('caps the response at the query cap and returns a UUID cursor', () => {
    const base = {
      id: id(1),
      name: 'A',
      systemKey: null,
      isSystem: false,
      basedOnRoleId: null,
      version: 1,
      createdAt: '2026-10-31T00:00:00.000Z',
      updatedAt: '2026-10-31T00:00:00.000Z',
    };
    const page = (n: number, nextCursor: string | null) => ({
      items: Array.from({ length: n }, () => base),
      nextCursor,
    });
    expect(ok(roleListResponseSchema, page(PAGE_LIMIT_MAX, id(2)))).toBe(true);
    expect(ok(roleListResponseSchema, page(PAGE_LIMIT_MAX + 1, null))).toBe(false);
    expect(ok(roleListResponseSchema, page(1, 'not-a-uuid'))).toBe(false);
    expect(roleListResponseSchema.parse(page(1, id(2).toUpperCase())).nextCursor).toBe(id(2));
    expect(ok(roleSchema, { ...base, grants: [], isSystem: true })).toBe(false);
    expect(ok(roleSchema, { ...base, grants: [], systemKey: 'owner' })).toBe(false);
  });

  it('names the field of a failed refinement and rejects ill-formed names', () => {
    const paths = (
      schema: { safeParse: (v: unknown) => { error?: { issues: { path: PropertyKey[] }[] } } },
      v: unknown,
    ) => schema.safeParse(v).error?.issues.map((i) => i.path.join('.'));
    expect(paths(roleCreateRequestSchema, { name: 'A' })).toEqual(['grants']);
    expect(paths(roleUpdateRequestSchema, { version: 1 })).toEqual(['name']);
    expect(ok(roleCreateRequestSchema, { name: 'a\ud800b', grants: [] })).toBe(false);
    expect(ok(roleCreateRequestSchema, { name: '\u2003\u00a0', grants: [] })).toBe(false);
  });

  it('accepts a stored role, even with a scope the catalogue no longer allows', () => {
    const role = {
      id: id(1),
      name: 'Chủ sở hữu',
      systemKey: 'owner',
      isSystem: true,
      basedOnRoleId: null,
      version: 1,
      createdAt: '2026-10-31T00:00:00.000Z',
      updatedAt: '2026-10-31T00:00:00.000Z',
      grants: [{ permission: 'tenant.settings', scope: 'branch' }],
    };
    expect(ok(roleSchema, role)).toBe(true);
    expect(ok(roleSchema, { ...role, tenantId: id(2) })).toBe(false);
    const summary: Partial<typeof role> = { ...role };
    delete summary.grants;
    expect(ok(roleListResponseSchema, { items: [summary], nextCursor: null })).toBe(true);
  });
});

describe('permission catalogue response', () => {
  it('matches PERMISSION_CATALOGUE exactly with stable label keys', () => {
    const res = permissionCatalogueResponse();
    expect(permissionCatalogueResponseSchema.safeParse(res).success).toBe(true);
    expect(res.items.map((e) => e.permission)).toEqual([...PERMISSIONS]);
    for (const e of res.items) {
      const def = PERMISSION_CATALOGUE[e.permission];
      expect(e).toMatchObject({
        module: def.module,
        scopes: [...def.scopes],
        sensitive: def.sensitive,
        systemOnly: def.systemOnly,
        phase: def.phase,
      });
      expect(e.labelKey).toBe(`permission.${e.permission}`);
      expect(e.moduleLabelKey).toBe(`permission.module.${def.module}`);
    }
    expect(res.items.find((e) => e.permission === 'channel.connect')?.systemOnly).toBe(true);
    // S8-02a: every inventory.* permission left phase 2 behind; no phase-2 entry remains in the catalogue.
    expect(res.items.some((e) => e.phase === 2)).toBe(false);
  });
});
