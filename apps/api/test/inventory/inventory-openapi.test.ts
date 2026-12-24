// Read the committed artifact; never regenerate it to make this contract test pass.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inventoryImageRoutes, inventoryRoutes } from './inventory-route-manifest.js';

const routesUnderTest = [...inventoryRoutes, ...inventoryImageRoutes];

type ObjectNode = Record<string, unknown>;
const object = (value: unknown): ObjectNode | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as ObjectNode)
    : undefined;
const document = JSON.parse(
  readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8'),
) as ObjectNode;
const paths = object(document.paths)!;
const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);
const normalize = (path: string) => path.replace(/^\/api(?=\/)/, '').replace(/\{[^}]+\}/g, '{id}');
const operations = Object.entries(paths).flatMap(([path, value]) => {
  // S25-04 import routes are specified and tested in product-import-http.test.ts; this oracle stays at 51 operations
  const p = normalize(path);
  if (!p.startsWith('/inventory/') || p.startsWith('/inventory/product-imports')) return [];
  return Object.entries(object(value) ?? {})
    .filter(([method]) => methods.has(method))
    .map(([method, operation]) => ({
      method: method.toUpperCase(),
      path,
      operation: object(operation)!,
    }));
});

function resolve(ref: string): unknown {
  expect(ref, 'inventory contracts must have locally resolvable refs').toMatch(/^#\//);
  let node: unknown = document;
  for (const token of ref.slice(2).split('/')) {
    node = object(node)?.[token.replaceAll('~1', '/').replaceAll('~0', '~')];
  }
  expect(node, `unresolved ${ref}`).toBeDefined();
  return node;
}

// Follow only roots reachable from this operation's request/response contract, not every schema
// in components. Walking all object/array children includes allOf/oneOf/anyOf/items/properties,
// response/header refs and requestBody refs, with cycle protection per traversal.
function visit(root: unknown, check: (node: ObjectNode) => void, seen = new Set<unknown>()) {
  if (root === null || typeof root !== 'object' || seen.has(root)) return;
  seen.add(root);
  if (Array.isArray(root)) {
    for (const child of root) visit(child, check, seen);
    return;
  }
  const node = root as ObjectNode;
  check(node);
  if (typeof node.$ref === 'string') visit(resolve(node.$ref), check, seen);
  for (const [key, child] of Object.entries(node)) {
    if (key !== '$ref') visit(child, check, seen);
  }
}

// Independent HTTP contract oracle: [success status, JSON request body required].
const contracts: Record<string, readonly [number, boolean]> = {
  'GET /inventory/products': [200, false],
  'GET /inventory/products/{id}': [200, false],
  'POST /inventory/products': [201, true],
  'PATCH /inventory/products/{id}': [200, true],
  'POST /inventory/products/{id}/archive': [200, false],
  'POST /inventory/products/{id}/restore': [200, false],
  'POST /inventory/products/image-uploads': [200, true], // S28-02b
  'POST /inventory/products/{id}/image': [200, true],
  'POST /inventory/products/{id}/image/remove': [200, true],
  'GET /inventory/suppliers': [200, false],
  'GET /inventory/suppliers/{id}': [200, false],
  'POST /inventory/suppliers': [201, true],
  'PATCH /inventory/suppliers/{id}': [200, true],
  'POST /inventory/suppliers/{id}/archive': [200, false],
  'POST /inventory/suppliers/{id}/restore': [200, false],
  'GET /inventory/warehouses': [200, false],
  'POST /inventory/warehouses': [201, true],
  'PATCH /inventory/warehouses/{id}': [200, true],
  'POST /inventory/warehouses/{id}/archive': [200, false],
  'POST /inventory/warehouses/{id}/restore': [200, false],
  'POST /inventory/warehouses/{id}/default': [200, true],
  'GET /inventory/services': [200, false],
  'GET /inventory/services/{id}/norms': [200, false],
  'PUT /inventory/services/{id}/norms': [200, true],
  'GET /inventory/settings': [200, false],
  'PUT /inventory/settings': [200, true],
  'GET /inventory/min-levels': [200, false],
  'PUT /inventory/min-levels': [200, true],
  'GET /inventory/alerts': [200, false],
  'GET /inventory/balances': [200, false],
  'GET /inventory/movements': [200, false],
  'GET /inventory/documents': [200, false],
  'GET /inventory/documents/{id}': [200, false],
  'POST /inventory/documents': [201, true],
  'POST /inventory/documents/{id}/reversal': [201, true],
  'GET /inventory/purchase-orders': [200, false],
  'GET /inventory/purchase-orders/{id}': [200, false],
  'POST /inventory/purchase-orders': [201, true],
  'PATCH /inventory/purchase-orders/{id}': [200, true],
  'POST /inventory/purchase-orders/{id}/approve': [200, true],
  'POST /inventory/purchase-orders/{id}/cancel': [200, true],
  'POST /inventory/purchase-orders/{id}/close': [200, true],
  'POST /inventory/purchase-orders/{id}/receipts': [201, true],
  'GET /inventory/purchase-orders/{id}/receipt-lot': [200, false],
  'GET /inventory/appointments/availability': [200, false],
  'GET /inventory/appointments/{id}/consumption-options': [200, false],
  'POST /inventory/appointments/{id}/consumption': [201, true],
  'GET /inventory/appointments/{id}/deduction': [200, false],
  'GET /inventory/pending-issues': [200, false],
  'POST /inventory/pending-issues/{id}/retry': [200, false],
  'POST /inventory/pending-issues/{id}/dismiss': [200, true],
};

function jsonSchema(contract: unknown): ObjectNode {
  const seen = new Set<unknown>();
  let node = object(contract);
  while (node && typeof node.$ref === 'string' && !seen.has(node)) {
    seen.add(node);
    node = object(resolve(node.$ref));
  }
  const schema = object(object(object(node?.content)?.['application/json'])?.schema);
  expect(schema, 'required contract must declare a JSON schema').toBeDefined();
  return schema!;
}

function assertRouteContract(route: { method: string; path: string }, op: ObjectNode) {
  const contract = contracts[`${route.method} ${normalize(route.path)}`];
  expect(contract, 'operation must have an independent contract expectation').toBeDefined();
  const [status, needsBody] = contract!;
  const success = object(op.responses)?.[String(status)];
  expect(success, `required success response ${status}`).toBeDefined();
  const roots = [jsonSchema(success)];
  if (needsBody) roots.push(jsonSchema(op.requestBody));
  for (const root of roots) {
    let meaningfulSchemas = 0;
    visit(root, (node) => {
      if (Object.keys(object(node.properties) ?? {}).length > 0) meaningfulSchemas++;
    });
    expect(
      meaningfulSchemas,
      'required contract must resolve to a meaningful schema',
    ).toBeGreaterThan(0);
  }
  // Continue checking every reachable contract for forbidden fields, including error responses.
  const allRoots = [op.requestBody, op.responses, op.parameters];
  for (const root of allRoots)
    visit(root, (node) => {
      const properties = object(node.properties);
      if (!properties) return;
      for (const name of Object.keys(properties)) {
        if (name === 'unitCostVnd' || name === 'salePriceVnd') continue; // S25-01b lot cost; S25-01c product sale price.
        expect(name, `${route.method} ${route.path} property ${name}`).not.toMatch(
          /price|cost|revenue|payment|currency/i,
        );
      }
    });
}

describe('committed inventory OpenAPI acceptance contracts', () => {
  it('has exactly the independently specified 51 method/path operations', () => {
    const expected = routesUnderTest.map((r) => `${r.method} ${normalize(r.path)}`).sort();
    const actual = operations.map((r) => `${r.method} ${normalize(r.path)}`).sort();
    expect(expected).toHaveLength(51);
    expect(new Set(expected).size).toBe(51);
    expect(actual).toEqual(expected);
    expect(Object.keys(contracts).sort()).toEqual(expected);
  });

  it('has no stock-balance/movement overwrite or sales operation', () => {
    for (const { method, path } of operations) {
      expect(path, `${method} ${path}`).not.toMatch(
        /\/(?:sales?|sale[-_]issues?|pos|checkout)(?:\/|$)/i,
      );
      if (/\/(?:balances|movements)(?:\/|$)/.test(path)) expect(method).toBe('GET');
    }
  });

  it.each(routesUnderTest)(
    '$method $path has reachable request and response schemas without forbidden price or cost fields',
    (route) => {
      const entry = operations.find(
        (op) => op.method === route.method && normalize(op.path) === normalize(route.path),
      );
      expect(entry).toBeDefined();
      assertRouteContract(route, entry!.operation);
    },
  );

  it('rejects a suppliers PATCH contract missing its requestBody', () => {
    const entry = operations.find(
      (op) => op.method === 'PATCH' && normalize(op.path) === '/inventory/suppliers/{id}',
    )!;
    const operation = structuredClone(entry.operation);
    delete operation.requestBody;
    expect(() => assertRouteContract(entry, operation)).toThrow();
  });

  it('rejects a suppliers PATCH contract missing its 200 success response', () => {
    const entry = operations.find(
      (op) => op.method === 'PATCH' && normalize(op.path) === '/inventory/suppliers/{id}',
    )!;
    const operation = structuredClone(entry.operation);
    delete object(operation.responses)!['200'];
    expect(() => assertRouteContract(entry, operation)).toThrow();
  });

  it.each(['missing', 'empty'] as const)(
    'rejects a suppliers PATCH contract with a %s success schema',
    (mutation) => {
      const entry = operations.find(
        (op) => op.method === 'PATCH' && normalize(op.path) === '/inventory/suppliers/{id}',
      )!;
      const operation = structuredClone(entry.operation);
      const success = object(object(operation.responses)!['200'])!;
      const media = object(object(success.content)!['application/json'])!;
      if (mutation === 'missing') delete media.schema;
      else media.schema = {};
      expect(() => assertRouteContract(entry, operation)).toThrow();
    },
  );

  it('rejects sale_issue, sale_return and balance overwrite fields in every reachable write input', () => {
    for (const { method, path, operation } of operations) {
      if (method === 'GET') continue;
      visit(operation.requestBody, (node) => {
        for (const kind of ['sale_issue', 'sale_return']) {
          if (Array.isArray(node.enum)) expect(node.enum, `${method} ${path}`).not.toContain(kind);
          expect(node.const, `${method} ${path}`).not.toBe(kind);
        }
        for (const name of Object.keys(object(node.properties) ?? {})) {
          expect(name, `${method} ${path}`).not.toMatch(
            /^(?:balance|stockBalance|stockQuantity|currentStock|onHand|onHandQuantity)$/i,
          );
        }
      });
    }
  });

  it('keeps stocktake counts, retail classification and reserved response movement kinds', () => {
    const properties = (
      operationPath: string,
      method: string,
      direction: 'requestBody' | 'responses',
    ) => {
      const op = operations.find(
        (entry) => entry.path === operationPath && entry.method === method,
      )!;
      const names: string[] = [];
      const enums: unknown[] = [];
      visit(op.operation[direction], (node) => {
        names.push(...Object.keys(object(node.properties) ?? {}));
        if (Array.isArray(node.enum)) enums.push(...node.enum);
      });
      return { names, enums };
    };
    const write = properties('/inventory/documents', 'POST', 'requestBody');
    expect(write.names).toContain('countedQuantity');
    expect(write.enums).toContain('stocktake');
    expect(write.enums).not.toContain('sale_issue');
    expect(write.enums).not.toContain('sale_return');
    expect(properties('/inventory/products', 'POST', 'requestBody').enums).toContain('retail');
    const movementKinds = properties('/inventory/movements', 'GET', 'responses').enums;
    expect(movementKinds).toContain('sale_issue');
    expect(movementKinds).toContain('sale_return');
  });
});
