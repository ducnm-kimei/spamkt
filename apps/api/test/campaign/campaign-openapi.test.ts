// S6-08a: no campaign, segment or tenant-campaign request body carries a phone, Zalo id or a raw
// customer id list (invariant 6: only CRM customers chosen by a segment are messaged).
import 'reflect-metadata';
import type { OpenAPIObject } from '@nestjs/swagger';
import { describe, expect, it } from 'vitest';
import { createOpenApiDocument } from '../../src/platform/openapi/document.js';

type Schema = {
  $ref?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  allOf?: Schema[];
  oneOf?: Schema[];
  anyOf?: Schema[];
};
const FORBIDDEN = /phone|sdt|zalo|uid|msisdn|customerids/i;
const PATHS = /^\/(campaigns|segments|tenant\/campaign)(\/|$)/;

function propertyNames(doc: OpenAPIObject, schema: Schema | undefined, seen = new Set<string>()) {
  if (schema === undefined) return [];
  const names: string[] = [];
  if (schema.$ref !== undefined) {
    if (seen.has(schema.$ref)) return [];
    seen.add(schema.$ref);
    const name = schema.$ref.split('/').at(-1)!;
    return propertyNames(doc, doc.components?.schemas?.[name] as Schema | undefined, seen);
  }
  for (const [key, child] of Object.entries(schema.properties ?? {}))
    names.push(key, ...propertyNames(doc, child, seen));
  for (const child of [
    schema.items,
    ...(schema.allOf ?? []),
    ...(schema.oneOf ?? []),
    ...(schema.anyOf ?? []),
  ])
    names.push(...propertyNames(doc, child, seen));
  return names;
}

describe('campaign request bodies (S6-08a)', () => {
  it('documents the draft operations', async () => {
    const doc = await createOpenApiDocument();
    expect(doc.paths['/campaigns']?.get?.operationId).toBe('listCampaigns');
    expect(doc.paths['/campaigns']?.post?.operationId).toBe('createCampaign');
    expect(doc.paths['/campaigns']?.post).toHaveProperty('x-permission', 'campaign.create');
    expect(doc.paths['/campaigns/{id}']?.get?.operationId).toBe('getCampaign');
  });

  it('carry no phone, Zalo id or customer id list', async () => {
    const doc = await createOpenApiDocument();
    const paths = Object.keys(doc.paths).filter((p) => PATHS.test(p));
    expect(paths).toEqual(expect.arrayContaining(['/campaigns', '/campaigns/{id}', '/segments']));
    const offending: string[] = [];
    let bodies = 0;
    for (const path of paths)
      for (const op of Object.values(doc.paths[path] ?? {})) {
        const content = (op as { requestBody?: { content?: Record<string, { schema?: Schema }> } })
          ?.requestBody?.content;
        for (const media of Object.values(content ?? {})) {
          bodies += 1;
          for (const name of propertyNames(doc, media.schema))
            if (FORBIDDEN.test(name)) offending.push(`${path}: ${name}`);
        }
      }
    expect(bodies).toBeGreaterThan(0);
    expect(offending).toEqual([]);
  });
});
