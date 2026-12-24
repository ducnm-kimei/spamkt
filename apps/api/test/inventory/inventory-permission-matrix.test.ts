// Real HTTP, seeded roles, Postgres RLS and Redis. No permission-guard metadata oracle.
import { SYSTEM_ROLE_TEMPLATES, type Permission, type PurchaseOrder } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import { consumptionWorld, type ConsumptionActor } from './consumption.fixture.js';
import {
  actorByRole,
  documentBody,
  documentVariants,
  inventoryRoles,
  inventoryRoutes,
  materialLine,
  optionsVariants,
  policies,
  productBody,
  type InventoryRoute,
} from './inventory-route-manifest.js';

let w: Awaited<ReturnType<typeof consumptionWorld>>;
type Reply = Awaited<ReturnType<typeof w.call>>;
type Prepared = { path: string; body?: unknown; key: string; success: number };
const root = '/inventory';
const result = (reply: Reply, status = 200) => {
  expect(reply.status, reply.text).toBe(status);
  return json(reply.text);
};
const rows = async <T extends Record<string, unknown>>(
  tenant: string,
  query: ReturnType<typeof sql>,
) => (await withTenant(tenant, (tx) => tx.execute<T>(query))).rows;

// Snapshot persisted state, not just HTTP errors: denied updates must not change existing rows.
const snapshot = (tenant = w.ta) =>
  rows(
    tenant,
    sql`SELECT
  (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY id),'[]') FROM products p) AS products,
  (SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY id),'[]') FROM product_units u) AS units,
  (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY id),'[]') FROM suppliers s) AS suppliers,
  (SELECT coalesce(jsonb_agg(to_jsonb(w) ORDER BY id),'[]') FROM warehouses w) AS warehouses,
  (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY id),'[]') FROM stock_documents d) AS documents,
  (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY id),'[]') FROM stock_movements m) AS movements,
  (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY warehouse_id,product_id,lot_code),'[]') FROM stock_balances b) AS balances,
  (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY product_id,lot_code),'[]') FROM stock_lots l) AS lots,
  (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY id),'[]') FROM stock_pending_issues p) AS pendingIssues,
  (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY appointment_id),'[]') FROM stock_auto_deduction_claims c) AS autoDeductionClaims,
  (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY id),'[]') FROM appointments a) AS appointments,
  (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY id),'[]') FROM purchase_orders o) AS orders,
  (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY id),'[]') FROM purchase_order_lines l) AS lines,
  (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY pending_issue_id),'[]') FROM stock_pending_issue_resolutions r) AS resolutions,
  (SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]') FROM inventory_settings s) AS settings,
  (SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY service_id),'[]') FROM service_material_norm_sets n) AS normSets,
  (SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY service_id,product_id),'[]') FROM service_material_norms n) AS norms,
  (SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY warehouse_id,product_id),'[]') FROM stock_min_levels n) AS minimums,
  (SELECT count(*)::int FROM audit_logs) AS audits,
  (SELECT count(*)::int FROM outbox_events) AS outbox`,
  );

const createProduct = async () =>
  result(await w.post('owner', `${root}/products`, productBody(uuid())), 201).id as string;
const createSupplier = async () =>
  result(await w.post('owner', `${root}/suppliers`, { name: `Matrix ${uuid()}` }), 201)
    .id as string;
const createWarehouse = async (branchId: string | null = w.branchA) =>
  result(await w.post('owner', `${root}/warehouses`, { name: `Matrix ${uuid()}`, branchId }), 201)
    .id as string;
const receipt = async (productId: string, warehouseId = w.whA) =>
  result(
    await w.post(
      'owner',
      `${root}/documents`,
      {
        kind: 'receipt',
        warehouseId,
        lines: [{ ...materialLine(productId, '10'), lotCode: 'MATRIX' }],
      },
      uuid(),
    ),
    201,
  ).id as string;
async function order(warehouseId = w.whA, approved = false) {
  const productId = await createProduct();
  const supplierId = await createSupplier();
  const created = result(
    await w.post('owner', `${root}/purchase-orders`, {
      supplierId,
      warehouseId,
      lines: [materialLine(productId, '10')],
    }),
    201,
  ) as unknown as PurchaseOrder;
  return approved
    ? (result(
        await w.post('owner', `${root}/purchase-orders/${created.id}/approve`, {
          expectedVersion: created.version,
        }),
      ) as unknown as PurchaseOrder)
    : created;
}
async function pending(warehouseId = w.whA) {
  const productId = await createProduct();
  const source = await receipt(productId, warehouseId);
  const id = uuid();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO stock_pending_issues
    (id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id)
    VALUES (${id}::uuid,${w.ta}::uuid,${w.apptA1}::uuid,${productId}::uuid,
      ${warehouseId}::uuid,1,'insufficient_stock',${source}::uuid)`),
  );
  return id;
}

// Fresh state-valid objects for every cell, including terminal transitions and reversals.
async function prepare(route: InventoryRoute, warehouseId = w.whA): Promise<Prepared> {
  const { method, path } = route;
  let id = uuid();
  let body: unknown;
  let query = '';
  let success = 200;
  if (path.startsWith(`${root}/products`)) {
    if (path.includes('{id}')) id = await createProduct();
    if (method === 'POST' && !path.includes('{id}')) {
      body = productBody(uuid());
      success = 201;
    }
    if (method === 'PATCH') body = { name: 'Updated matrix product', expectedVersion: 1 };
  } else if (path.startsWith(`${root}/suppliers`)) {
    if (path.includes('{id}')) id = await createSupplier();
    if (method === 'POST' && !path.includes('{id}')) {
      body = { name: `Matrix ${uuid()}` };
      success = 201;
    }
    if (method === 'PATCH') body = { name: 'Updated matrix supplier', expectedVersion: 1 };
  } else if (path.startsWith(`${root}/warehouses`)) {
    if (path.includes('{id}')) id = await createWarehouse();
    if (method === 'POST' && !path.includes('{id}')) {
      body = { name: `Matrix ${uuid()}`, branchId: w.branchA };
      success = 201;
    }
    if (method === 'PATCH') body = { name: `Renamed ${uuid()}`, expectedVersion: 1 };
    if (path.endsWith('/default')) body = { expectedVersion: 1 };
  } else if (path.includes('/norms') && method === 'PUT') {
    const current = result(await w.get('owner', `${root}/services/${w.service}/norms`));
    body = {
      expectedVersion: current.version,
      lines: [
        { productId: w.p1, quantity: '10' },
        { productId: w.p2, quantity: '1' },
      ],
    };
  } else if (path === `${root}/settings` && method === 'PUT') {
    const current = result(await w.get('owner', path));
    body = {
      expectedVersion: current.version,
      autoDeductEnabled: false,
      expiryAlertDays: 30,
      requireSecondApprover: false,
    };
  } else if (path === `${root}/min-levels` && method === 'PUT') {
    body = {
      warehouseId,
      levels: [{ productId: await createProduct(), minQuantity: '1', expectedVersion: 0 }],
    };
  } else if (path.startsWith(`${root}/documents`)) {
    if (path.includes('{id}')) id = await receipt(await createProduct(), warehouseId);
    if (method === 'POST') {
      success = 201;
      body = path.endsWith('/reversal')
        ? { reasonCode: 'matrix' }
        : documentBody(await createProduct(), warehouseId);
    }
  } else if (path.startsWith(`${root}/purchase-orders`)) {
    if (path.includes('{id}')) {
      const po = await order(warehouseId, /\/(close|receipts|receipt-lot)$/.test(path));
      id = po.id;
      if (method === 'PATCH') body = { expectedVersion: po.version, note: 'Matrix update' };
      if (path.endsWith('/approve')) body = { expectedVersion: po.version };
      if (/\/(cancel|close)$/.test(path))
        body = { expectedVersion: po.version, reason: 'Matrix reason' };
      if (path.endsWith('/receipts')) {
        body = { lines: [{ lineId: po.lines[0]!.id, enteredUnit: 'ea', enteredQuantity: '1' }] };
        success = 201;
      }
      if (path.endsWith('/receipt-lot'))
        query = `?productId=${po.lines[0]!.productId}&lotCode=MATRIX`;
    } else if (method === 'POST') {
      body = {
        supplierId: await createSupplier(),
        warehouseId,
        lines: [materialLine(await createProduct())],
      };
      success = 201;
    }
  } else if (path.endsWith('/consumption')) {
    await receipt(w.p2);
    body = { warehouseId, lines: [materialLine(w.p2)] };
    success = 201;
  } else if (path.startsWith(`${root}/pending-issues`) && path.includes('{id}')) {
    id = await pending(warehouseId);
    if (path.endsWith('/dismiss')) body = { reason: 'Matrix dismissal' };
  }
  if (path.endsWith('/restore'))
    result(await w.post('owner', path.replace('{id}', id).replace('/restore', '/archive')));
  return {
    path:
      path
        .replace('{id}', id)
        .replace('{serviceId}', w.service)
        .replace('{appointmentId}', w.apptA1) + query,
    body,
    success,
    key: uuid(),
  };
}
const invoke = (actor: ConsumptionActor, route: InventoryRoute, target: Prepared) =>
  w.call(actor, route.method, target.path, target.body, target.key);
const deny = async (
  actor: ConsumptionActor,
  route: InventoryRoute,
  target: Prepared,
  expected: string,
) => {
  const before = await snapshot();
  const foreignBefore = await snapshot(w.tb);
  const reply = await invoke(actor, route, target);
  expect(codeOf(reply), `${actor} ${route.method} ${target.path}: ${reply.text}`).toBe(expected);
  expect(await snapshot()).toEqual(before);
  expect(await snapshot(w.tb)).toEqual(foreignBefore);
};

beforeAll(async () => {
  w = await consumptionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

describe('independent inventory authorization oracle', () => {
  it('pins all five template grants and their real seeded DB copies without editing them', async () => {
    const expected = {
      owner: {
        'inventory.view': 'all',
        'inventory.manage': 'all',
        'inventory.consume': 'all',
        'inventory.cost_view': 'all',
      },
      manager: {
        'inventory.view': 'branch',
        'inventory.manage': 'branch',
        'inventory.consume': 'branch',
        'inventory.cost_view': 'branch',
      },
      doctor: { 'inventory.view': 'all' },
      sale: {},
      technician: { 'inventory.consume': 'assigned' },
    };
    for (const role of inventoryRoles) {
      expect(
        Object.fromEntries(
          Object.entries(SYSTEM_ROLE_TEMPLATES[role].grants).filter(([key]) =>
            key.startsWith('inventory.'),
          ),
        ),
      ).toEqual(expected[role]);
      const actual = await rows<{ key: string; scope: string }>(
        w.ta,
        sql`SELECT
        p.permission_key AS key,p.scope FROM role_permissions p JOIN roles r ON r.id=p.role_id
        WHERE r.system_key=${role} AND p.permission_key LIKE 'inventory.%'`,
      );
      expect(Object.fromEntries(actual.map((g) => [g.key, g.scope]))).toEqual(expected[role]);
    }
    expect(inventoryRoutes).toHaveLength(48);
  });
});

describe.each(inventoryRoutes)('$method $path five seeded roles', (route) => {
  it.each(inventoryRoles)('%s has the independently specified in-scope outcome', async (role) => {
    const target = await prepare(route);
    const expected = policies[route.policy][inventoryRoles.indexOf(role)];
    if (expected === 403) await deny(actorByRole[role], route, target, '403 PERMISSION_DENIED');
    else {
      const before = route.method === 'GET' ? await snapshot() : undefined;
      const foreignBefore = route.method === 'GET' ? await snapshot(w.tb) : undefined;
      result(await invoke(actorByRole[role], route, target), target.success);
      if (route.method === 'GET') {
        expect(await snapshot()).toEqual(before);
        expect(await snapshot(w.tb)).toEqual(foreignBefore);
      }
    }
  });
});

describe.each(inventoryRoutes)('$method $path gate ordering', (route) => {
  it('eligible owner sees disabled plan, with no persisted effects', async () => {
    const target = await prepare(route);
    await w.setInventoryEnabled(false);
    try {
      await deny('owner', route, target, '403 INVENTORY_DISABLED');
    } finally {
      await w.setInventoryEnabled(true);
    }
  });
  it('missing permission wins over disabled plan disclosure', async () => {
    const target = await prepare(route);
    await w.setInventoryEnabled(false);
    try {
      await deny('sale', route, target, '403 PERMISSION_DENIED');
    } finally {
      await w.setInventoryEnabled(true);
    }
  });
});

describe('policy variants do not inflate the 48-operation manifest', () => {
  it.each(documentVariants)(
    '%s document requires manage, including both transfer endpoints',
    async (kind) => {
      const route = inventoryRoutes.find(
        (r) => r.method === 'POST' && r.path === `${root}/documents`,
      )!;
      for (const role of inventoryRoles) {
        const p = await createProduct();
        await receipt(p);
        const target = {
          path: route.path,
          body: documentBody(p, w.whA, kind, w.whB),
          key: uuid(),
          success: 201,
        };
        if (role === 'owner') result(await invoke('owner', route, target), 201);
        else if (role === 'manager' && kind !== 'transfer')
          result(await invoke('mgrA', route, target), 201);
        else
          await deny(
            actorByRole[role],
            route,
            target,
            role === 'manager' ? '404 NOT_FOUND' : '403 PERMISSION_DENIED',
          );
      }
    },
  );
  it.each(optionsVariants)(
    'consumption-options $query retains its own policy',
    async ({ query, policy }) => {
      for (const role of inventoryRoles) {
        const reply = await w.get(
          actorByRole[role],
          `${root}/appointments/${w.apptA1}/consumption-options${query}`,
        );
        const expected = policies[policy][inventoryRoles.indexOf(role)];
        if (expected === 403) expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
        else {
          const body = result(reply);
          if (query === '?includeExtra=true') expect(body).toHaveProperty('extraMaterials');
          else expect(body).not.toHaveProperty('extraMaterials');
        }
      }
    },
  );
});

describe('resource boundaries and current access', () => {
  const scopedWrites = inventoryRoutes.filter((r) => r.policy === 'manage' && r.method !== 'GET');
  it.each(scopedWrites)(
    '$method $path hides other-branch and central write targets',
    async (route) => {
      for (const warehouseId of [w.whB, w.central]) {
        const target = await prepare(route, warehouseId);
        if (route.path.startsWith(`${root}/warehouses`)) {
          if (route.path.includes('{id}')) {
            const id = await createWarehouse(warehouseId === w.central ? null : w.branchB);
            if (route.path.endsWith('/restore'))
              result(await w.post('owner', `${root}/warehouses/${id}/archive`));
            target.path = route.path.replace('{id}', id);
          } else
            target.body = {
              name: `Hidden ${uuid()}`,
              branchId: warehouseId === w.central ? null : w.branchB,
            };
        }
        await deny('mgrA', route, target, '404 NOT_FOUND');
      }
    },
  );

  it.each(inventoryRoutes.filter((r) => /\{(id|appointmentId|serviceId)\}/.test(r.path)))(
    '$method $path hides another tenant path and preserves both tenants',
    async (route) => {
      const target = await prepare(route);
      await deny('ownerB', route, target, '404 NOT_FOUND');
    },
  );

  it('filters scoped collections but preserves tenant-wide catalogues and settings', async () => {
    const bDoc = await receipt(await createProduct(), w.whB);
    const centralDoc = await receipt(await createProduct(), w.central);
    const bOrder = await order(w.whB);
    const centralOrder = await order(w.central);
    for (const path of ['warehouses', 'balances', 'movements', 'documents', 'purchase-orders']) {
      const reply = await w.get('mgrA', `${root}/${path}?limit=50`);
      const page = result(reply);
      const items = page.items as Record<string, unknown>[];
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        expect(item.warehouseId ?? item.id).not.toBe(w.whB);
        expect(item.warehouseId ?? item.id).not.toBe(w.central);
        expect([bDoc, centralDoc, bOrder.id, centralOrder.id]).not.toContain(item.id);
      }
    }
    for (const actor of ['owner', 'mgrA', 'doctor'] as const) {
      expect(result(await w.get(actor, `${root}/products/${w.p1}`)).id).toBe(w.p1);
      expect(result(await w.get(actor, `${root}/services/${w.service}/norms`)).serviceId).toBe(
        w.service,
      );
      result(await w.get(actor, `${root}/settings`));
    }
    const before = await snapshot();
    expect(result(await w.get('tech', `${root}/appointments/availability`))).toEqual({
      enabled: true,
    });
    expect(await snapshot()).toEqual(before);
  });

  it('rejects foreign references nested in writes without touching foreign or local state', async () => {
    const foreignProduct = result(
      await w.post('ownerB', `${root}/products`, productBody(uuid())),
      201,
    ).id as string;
    const foreignSupplier = result(
      await w.post('ownerB', `${root}/suppliers`, { name: 'Foreign supplier' }),
      201,
    ).id as string;
    const foreignWarehouse = result(
      await w.post('ownerB', `${root}/warehouses`, { name: 'Foreign central', branchId: null }),
      201,
    ).id as string;
    const supplierId = await createSupplier();
    const cases = [
      ['POST', `${root}/documents`, documentBody(foreignProduct, w.whA)],
      ['POST', `${root}/documents`, documentBody(w.p2, foreignWarehouse)],
      ['POST', `${root}/documents`, documentBody(w.p2, w.whA, 'transfer', foreignWarehouse)],
      [
        'POST',
        `${root}/purchase-orders`,
        { supplierId: foreignSupplier, warehouseId: w.whA, lines: [materialLine(w.p2)] },
      ],
      [
        'POST',
        `${root}/purchase-orders`,
        { supplierId, warehouseId: w.whA, lines: [materialLine(foreignProduct)] },
      ],
      [
        'PUT',
        `${root}/min-levels`,
        {
          warehouseId: w.whA,
          levels: [{ productId: foreignProduct, minQuantity: '1', expectedVersion: 0 }],
        },
      ],
      [
        'PUT',
        `${root}/services/${w.service}/norms`,
        {
          expectedVersion: result(await w.get('owner', `${root}/services/${w.service}/norms`))
            .version,
          lines: [{ productId: foreignProduct, quantity: '1' }],
        },
      ],
      [
        'POST',
        `${root}/appointments/${w.apptA1}/consumption`,
        { warehouseId: w.whA, lines: [materialLine(foreignProduct)] },
      ],
    ] as const;
    for (const [method, path, body] of cases) {
      const before = await snapshot();
      const foreignBefore = await snapshot(w.tb);
      // Norm replacement deliberately treats missing/foreign/retail material alike.
      expect(codeOf(await w.call('owner', method, path, body, uuid()))).toBe(
        path.endsWith('/norms') ? '422 NORM_INVALID' : '404 NOT_FOUND',
      );
      expect(await snapshot()).toEqual(before);
      expect(await snapshot(w.tb)).toEqual(foreignBefore);
    }
  });

  it('assigned technician needs its own appointment, same-branch warehouse and norm material', async () => {
    for (const suffix of ['consumption-options', 'deduction', 'consumption']) {
      const method = suffix === 'consumption' ? 'POST' : 'GET';
      const body =
        method === 'POST' ? { warehouseId: w.whA, lines: [materialLine(w.p2)] } : undefined;
      const before = await snapshot();
      expect(
        codeOf(
          await w.call('tech', method, `${root}/appointments/${w.apptA2}/${suffix}`, body, uuid()),
        ),
      ).toBe('404 NOT_FOUND');
      expect(await snapshot()).toEqual(before);
    }
    for (const [warehouseId, productId, expected] of [
      [w.whB, w.p2, '404 NOT_FOUND'],
      [w.central, w.p2, '404 NOT_FOUND'],
      [w.whA, w.p3, '422 PRODUCT_NOT_IN_NORM'],
    ] as const) {
      const before = await snapshot();
      expect(
        codeOf(
          await w.post(
            'tech',
            `${root}/appointments/${w.apptA1}/consumption`,
            {
              warehouseId,
              lines: [materialLine(productId)],
            },
            uuid(),
          ),
        ),
      ).toBe(expected);
      expect(await snapshot()).toEqual(before);
    }
  });

  it.each(['permission', 'scope'] as const)(
    'warm reads cannot continue after revoked %s',
    async (change) => {
      const grants = [
        { permission: 'inventory.view' as Permission, scope: 'branch' as const },
        { permission: 'inventory.manage' as Permission, scope: 'branch' as const },
        { permission: 'inventory.consume' as Permission, scope: 'branch' as const },
      ];
      const role = await w.setPermissions('tech2', grants, [w.branchA, w.branchB]);
      const paths = [
        `${root}/appointments/${w.apptA1}/deduction`,
        `${root}/appointments/${w.apptA1}/consumption-options`,
      ];
      for (const path of paths) result(await w.get('tech2', path));
      if (change === 'scope') await role.setBranches([w.branchB], { invalidateCache: false });
      else
        for (const grant of grants) await role.revoke(grant.permission, { invalidateCache: false });
      const before = await snapshot();
      for (const path of paths)
        expect(codeOf(await w.get('tech2', path))).toBe(
          change === 'scope' ? '404 NOT_FOUND' : '403 PERMISSION_DENIED',
        );
      expect(
        codeOf(
          await w.post(
            'tech2',
            `${root}/appointments/${w.apptA1}/consumption`,
            {
              warehouseId: w.whA,
              lines: [materialLine(w.p2)],
            },
            uuid(),
          ),
        ),
      ).toBe(change === 'scope' ? '404 NOT_FOUND' : '403 PERMISSION_DENIED');
      expect(await snapshot()).toEqual(before);
    },
  );

  it.each(['products', 'suppliers', 'services'] as const)(
    '%s lists only its own matching canary when both tenants match the same query',
    async (collection) => {
      const token = `canary-${uuid()}`;
      const canaries: { actor: 'owner' | 'ownerB'; id: string }[] = [];
      for (const [actor, tenant] of [
        ['owner', w.ta],
        ['ownerB', w.tb],
      ] as const) {
        const name = `${token} ${actor}`;
        let id: string;
        if (collection === 'services') {
          id = uuid();
          await withTenant(tenant, (tx) =>
            tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
              VALUES (${id}::uuid, ${tenant}::uuid, ${name}, 30, 0)`),
          );
        } else {
          const body = collection === 'products' ? { ...productBody(uuid()), name } : { name };
          id = result(await w.post(actor, `${root}/${collection}`, body), 201).id as string;
        }
        canaries.push({ actor, id });
      }
      expect(canaries[0]!.id).not.toBe(canaries[1]!.id);
      for (const own of canaries) {
        const foreign = canaries.find((entry) => entry.actor !== own.actor)!;
        const page = result(
          await w.get(own.actor, `${root}/${collection}?q=${encodeURIComponent(token)}&limit=50`),
        );
        const ids = (page.items as { id: string }[]).map((item) => item.id);
        expect(ids).toContain(own.id);
        expect(ids).not.toContain(foreign.id);
        expect(page.nextCursor).toBeNull();
      }
    },
  );

  it.each([
    'products',
    'suppliers',
    'warehouses',
    'services',
    'min-levels',
    'alerts',
    'balances',
    'movements',
    'documents',
    'purchase-orders',
    'pending-issues',
  ])('%s returns a valid empty page without phantom records', async (collection) => {
    const query = ['products', 'suppliers', 'services'].includes(collection)
      ? `?q=${uuid()}`
      : collection === 'warehouses'
        ? '?status=archived'
        : '';
    const reply = await w.get('ownerB', `${root}/${collection}${query}`);
    const page = result(reply);
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it('replay and duplicate document keys preserve the ledger and precise conflict contract', async () => {
    const route = inventoryRoutes.find(
      (r) => r.method === 'POST' && r.path === `${root}/documents`,
    )!;
    const target = await prepare(route);
    const created = result(await invoke('owner', route, target), 201);
    const before = await snapshot();
    expect(result(await invoke('owner', route, target)).id).toBe(created.id);
    expect(await snapshot()).toEqual(before);
    await deny(
      'owner',
      route,
      { ...target, body: { ...(target.body as object), note: 'different hash' } },
      '409 IDEMPOTENCY_KEY_REUSED',
    );
    await deny('mgrA', route, target, '409 IDEMPOTENCY_KEY_REUSED');
  });

  it('purchase receipt replay and pending resolution duplicates never append another ledger row', async () => {
    const route = inventoryRoutes.find((r) => r.path.endsWith('/{id}/receipts'))!;
    const target = await prepare(route);
    const created = result(await invoke('owner', route, target), 201);
    const before = await snapshot();
    expect(result(await invoke('owner', route, target))).toEqual(created);
    expect(await snapshot()).toEqual(before);
    const pendingRoute = inventoryRoutes.find((r) => r.path.endsWith('/{id}/retry'))!;
    const pendingTarget = await prepare(pendingRoute);
    result(await invoke('owner', pendingRoute, pendingTarget));
    await deny('owner', pendingRoute, pendingTarget, '409 PENDING_ISSUE_RESOLVED');
  });
});
