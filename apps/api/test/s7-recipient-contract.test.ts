// S7-20a; Q-65/Q-66; invariants 6 and 10: CRM files and reports never select message recipients.
import 'reflect-metadata';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OpenAPIObject } from '@nestjs/swagger';
import { beforeAll, describe, expect, it } from 'vitest';
import { createOpenApiDocument } from '../src/platform/openapi/document.js';

type Input = {
  $ref?: string;
  name?: string;
  properties?: Record<string, Input>;
  items?: Input;
  allOf?: Input[];
  oneOf?: Input[];
  anyOf?: Input[];
  schema?: Input;
  content?: Record<string, { schema?: Input }>;
};
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const FORBIDDEN = new Set([
  'phone',
  'phones',
  'phonenumber',
  'phonenumbers',
  'zaloid',
  'zaloids',
  'zalouid',
  'zalouids',
  'uid',
  'uids',
  'recipient',
  'recipients',
  'recipientids',
  'customerids',
  'importid',
  'import_id',
  'customerimportid',
  'exportid',
  'export_id',
  'customerexportid',
]);
const GLOBAL_FORBIDDEN = new Set([
  'recipient',
  'recipients',
  'recipientids',
  'importid',
  'import_id',
  'exportid',
  'export_id',
]);
const GUARDED =
  /^\/(campaigns|segments|tenant\/campaign|reports|dashboard|customers\/imports|customers\/exports)(\/|$)/;

/** Resolve local JSON pointers for schemas, parameters and request bodies; fail closed on bad refs. */
function reference(doc: OpenAPIObject, ref: string): Input {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported OpenAPI reference: ${ref}`);
  let value: unknown = doc;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object')
      throw new Error(`Unresolved OpenAPI reference: ${ref}`);
    value = (value as Record<string, unknown>)[key];
  }
  if (value === null || typeof value !== 'object')
    throw new Error(`Unresolved OpenAPI reference: ${ref}`);
  return value as Input;
}

function inputNames(doc: OpenAPIObject, input: Input | undefined, seen = new Set<string>()) {
  if (input === undefined) return [];
  const names: string[] = input.name === undefined ? [] : [input.name];
  if (input.$ref !== undefined && !seen.has(input.$ref))
    names.push(...inputNames(doc, reference(doc, input.$ref), new Set(seen).add(input.$ref)));
  for (const [name, child] of Object.entries(input.properties ?? {}))
    names.push(name, ...inputNames(doc, child, seen));
  for (const child of [
    input.schema,
    input.items,
    ...(input.allOf ?? []),
    ...(input.oneOf ?? []),
    ...(input.anyOf ?? []),
    ...Object.values(input.content ?? {}).map((media) => media.schema),
  ])
    names.push(...inputNames(doc, child, seen));
  return names;
}

function assertNoRecipientInputs(doc: OpenAPIObject, guarded: boolean) {
  const offending: string[] = [];
  const forbidden = guarded ? FORBIDDEN : GLOBAL_FORBIDDEN;
  for (const [path, item] of Object.entries(doc.paths)) {
    if (guarded && !GUARDED.test(path)) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (op === undefined) continue;
      const names = [
        ...(item.parameters ?? []).flatMap((param) => inputNames(doc, param as Input)),
        ...(op.parameters ?? []).flatMap((param) => inputNames(doc, param as Input)),
        ...inputNames(doc, op.requestBody as Input | undefined),
      ];
      for (const name of new Set(names))
        if (forbidden.has(name.toLowerCase().replace(/[_-]/g, '')))
          offending.push(`${method.toUpperCase()} ${path}: ${name}`);
    }
  }
  if (offending.length > 0) throw new Error(offending.join('\n'));
}

describe('S7 recipient OpenAPI contract', () => {
  let doc: OpenAPIObject;
  beforeAll(async () => {
    doc = await createOpenApiDocument();
  });

  it('no guarded operation accepts a recipient identifier', () => {
    expect(() => assertNoRecipientInputs(doc, true)).not.toThrow();
  });

  it('no operation anywhere accepts recipients, recipientIds, importId or exportId', () => {
    expect(() => assertNoRecipientInputs(doc, false)).not.toThrow();
  });

  it('rejects phones behind a request-body ref, allOf, oneOf and array items', () => {
    const fixture: OpenAPIObject = {
      ...doc,
      paths: {
        '/campaigns/{id}/x': {
          post: { responses: {}, requestBody: { $ref: '#/components/requestBodies/Recipients' } },
        },
      },
      components: {
        requestBodies: {
          Recipients: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Nested' } },
            },
          },
        },
        schemas: {
          Nested: {
            allOf: [
              {
                oneOf: [{ type: 'array', items: { properties: { phones: { type: 'string' } } } }],
              },
            ],
            properties: { next: { $ref: '#/components/schemas/Nested' } },
          },
        },
      },
    };
    expect(() => assertNoRecipientInputs(fixture, true)).toThrow('POST /campaigns/{id}/x: phones');
  });

  it.each(['path', 'operation'] as const)(
    'rejects zaloIds in a referenced %s query parameter',
    (where) => {
      const parameter = { $ref: '#/components/parameters/Filter' };
      const fixture: OpenAPIObject = {
        ...doc,
        paths: {
          '/reports/campaigns': {
            ...(where === 'path' ? { parameters: [parameter] } : {}),
            get: { responses: {}, ...(where === 'operation' ? { parameters: [parameter] } : {}) },
          },
        },
        components: {
          parameters: { Filter: { in: 'query', name: 'zaloIds', schema: { type: 'string' } } },
        },
      };
      expect(() => assertNoRecipientInputs(fixture, true)).toThrow(
        'GET /reports/campaigns: zaloIds',
      );
    },
  );

  it('rejects importId on POST /customers/exports in both checks', () => {
    const fixture: OpenAPIObject = {
      ...doc,
      paths: {
        '/customers/exports': {
          post: {
            responses: {},
            requestBody: {
              content: {
                'application/json': {
                  schema: { properties: { importId: { type: 'string' } } },
                },
              },
            },
          },
        },
      },
    };
    for (const guarded of [true, false])
      expect(() => assertNoRecipientInputs(fixture, guarded)).toThrow(
        'POST /customers/exports: importId',
      );
  });

  it.each(METHODS)('checks global forbidden names on an unguarded %s operation', (method) => {
    for (const name of [
      'recipient',
      'recipients',
      'recipientIds',
      'importId',
      'import_id',
      'exportId',
      'export_id',
    ]) {
      const fixture: OpenAPIObject = {
        ...doc,
        paths: {
          '/future': {
            [method]: {
              responses: {},
              parameters: [{ in: 'query', name, schema: { type: 'string' } }],
            },
          },
        },
      };
      expect(() => assertNoRecipientInputs(fixture, false)).toThrow(
        `${method.toUpperCase()} /future: ${name}`,
      );
    }
  });

  it('the guarded surface is complete', () => {
    const paths = Object.keys(doc.paths).filter((path) => GUARDED.test(path));
    expect(paths).toEqual(
      expect.arrayContaining([
        '/campaigns',
        '/campaigns/{id}/report',
        '/campaigns/{id}/recipients',
        '/campaigns/{id}/enrollments',
        '/campaigns/eligibility-preview',
        '/reports/campaigns',
        '/customers/imports',
        '/customers/imports/{id}/confirm',
        '/customers/exports',
        '/dashboard',
      ]),
    );
  });
});

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(join(sourceRoot, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    return entry.isDirectory()
      ? sources(path)
      : path.endsWith('.ts') && !path.endsWith('.test.ts')
        ? [path]
        : [];
  });
}
function prefixedSources(dir: string, prefix: string): string[] {
  return readdirSync(join(sourceRoot, dir), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith(prefix) &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.test.ts'),
    )
    .map((entry) => `${dir}/${entry.name}`);
}
function sendPathViolations(text: string): string[] {
  const errors: string[] = [];
  for (const [, spec] of text.matchAll(/\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    if (
      spec &&
      [
        'chat/send/',
        'gateway-client',
        'modules/channel/',
        'chat/outbound',
        'campaign-step-feed',
        'campaign-schedule',
        'campaign-dispatch',
      ].some((part) => spec.includes(part))
    )
      errors.push(`send import: ${spec}`);
  }
  // campaign-feed enqueues `campaign.send`: only its COUNTS_AS_SENT constant may be imported.
  for (const [, names] of text.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*['"][^'"]*campaign-feed[^'"]*['"]/g,
  )) {
    if (names?.split(',').some((name) => name.trim() !== '' && name.trim() !== 'COUNTS_AS_SENT'))
      errors.push(`campaign-feed import: ${names.trim()}`);
  }
  if (/import\s+\*\s+as\s+\w+\s+from\s*['"][^'"]*campaign-feed/.test(text))
    errors.push('campaign-feed namespace import');
  if (/['"]campaign\.dispatch['"]/.test(text)) errors.push('dispatch job');
  if (/\bsendJob\s*\(/.test(text)) errors.push('sendJob');
  if (/queueOutboundMessage/.test(text)) errors.push('queueOutboundMessage');
  if (/type\s*:\s*['"](message|campaign)\.send['"]/.test(text)) errors.push('send job');
  return errors;
}

describe('S7 modules never reach a send path', () => {
  it('keeps imports, exports, reports, eligibility and segment previews away from sending', () => {
    const groups = [
      sources('modules/customer/import'),
      prefixedSources('modules/customer', 'customer-export'),
      prefixedSources('modules/campaign', 'campaign-report'),
      prefixedSources('modules/campaign', 'campaign-eligibility'),
      prefixedSources('modules/campaign', 'segment-preview'),
    ];
    for (const files of groups) expect(files.length).toBeGreaterThan(0);
    expect(
      groups
        .flat()
        .flatMap((path) =>
          sendPathViolations(readFileSync(join(sourceRoot, path), 'utf8')).map(
            (rule) => `${path}: ${rule}`,
          ),
        ),
    ).toEqual([]);
  });

  it.each([
    [
      "import x from '../chat/send/outbound.repository.js'",
      'send import: ../chat/send/outbound.repository.js',
    ],
    ["const x = import('./gateway-client.js')", 'send import: ./gateway-client.js'],
    [
      "const x = require('../../modules/channel/client.js')",
      'send import: ../../modules/channel/client.js',
    ],
    ["export { x } from '../chat/outbound.js'", 'send import: ../chat/outbound.js'],
    ['sendJob(tenant, message)', 'sendJob'],
    ['queueOutboundMessage(tx, input)', 'queueOutboundMessage'],
    ["{ type: 'message.send' }", 'send job'],
    ['{ type: "campaign.send" }', 'send job'],
  ])('rejects a send path: %s', (text, error) => {
    expect(sendPathViolations(text)).toEqual([error]);
  });
});
