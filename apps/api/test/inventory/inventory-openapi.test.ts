// Read the committed artifact; never regenerate it to make this contract test pass.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inventoryRoutes } from './inventory-route-manifest.js';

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
  if (!normalize(path).startsWith('/inventory/')) return [];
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

describe('committed inventory OpenAPI acceptance contracts', () => {
  it('has exactly the independently specified 48 method/path operations', () => {
    const expected = inventoryRoutes.map((r) => `${r.method} ${normalize(r.path)}`).sort();
    const actual = operations.map((r) => `${r.method} ${normalize(r.path)}`).sort();
    expect(expected).toHaveLength(48);
    expect(new Set(expected).size).toBe(48);
    expect(actual).toEqual(expected);
  });

  it('has no stock-balance/movement overwrite or sales operation', () => {
    for (const { method, path } of operations) {
      expect(path, `${method} ${path}`).not.toMatch(
        /\/(?:sales?|sale[-_]issues?|pos|checkout)(?:\/|$)/i,
      );
      if (/\/(?:balances|movements)(?:\/|$)/.test(path)) expect(method).toBe('GET');
    }
  });

  it.each(inventoryRoutes)(
    '$method $path has reachable request and response schemas without price or cost fields',
    (route) => {
      const entry = operations.find(
        (op) => op.method === route.method && normalize(op.path) === normalize(route.path),
      );
      expect(entry).toBeDefined();
      const op = entry!.operation;
      expect(object(op.responses)).toBeDefined();
      const roots = [op.requestBody, op.responses, op.parameters];
      let schemaObjects = 0;
      for (const root of roots)
        visit(root, (node) => {
          const properties = object(node.properties);
          if (!properties) return;
          schemaObjects++;
          for (const name of Object.keys(properties)) {
            expect(name, `${route.method} ${route.path} property ${name}`).not.toMatch(
              /price|cost|revenue|payment|currency/i,
            );
          }
        });
      expect(schemaObjects, 'must inspect real reachable schemas, including refs').toBeGreaterThan(
        0,
      );
    },
  );

  it('rejects sale_issue and balance overwrite fields in every reachable write input', () => {
    for (const { method, path, operation } of operations) {
      if (method === 'GET') continue;
      visit(operation.requestBody, (node) => {
        if (Array.isArray(node.enum))
          expect(node.enum, `${method} ${path}`).not.toContain('sale_issue');
        expect(node.const, `${method} ${path}`).not.toBe('sale_issue');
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
    expect(properties('/inventory/products', 'POST', 'requestBody').enums).toContain('retail');
    expect(properties('/inventory/movements', 'GET', 'responses').enums).toContain('sale_issue');
  });
});
