// S6-15a: recipient selection comes only from CRM segment filters, never caller-supplied identities.
import {
  campaignActionBodySchema,
  campaignCreateSchema,
  campaignListQuerySchema,
  campaignPatchSchema,
  campaignRecipientQuerySchema,
  campaignRejectSchema,
  campaignSettingsSchema,
  segmentCreateSchema,
  segmentFilterV1Schema,
  segmentListQuerySchema,
  segmentPatchSchema,
  segmentPreviewBodySchema,
} from '@spamkt/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import type { Reply } from '../support/http.js';

const ID = '01900000-0000-7000-8000-000000000001';
const FORBIDDEN_KEY = /phone|msisdn|zalo|uid|recipient|customerid|externalid|thread/i;
const filter = {
  tiers: ['vip'],
  sale: { kind: 'sale', userIds: [ID] },
  appointment: { kind: 'completed_between', from: '2011-03-11', to: '2011-03-12' },
};
const campaignBody = {
  name: 'Recipient contract',
  branchId: ID,
  channelAccountId: ID,
  segmentId: ID,
  template: 'Chào {ten_khach}',
  startsAt: null,
};
const segmentBody = { name: 'Recipient contract', branchId: ID, filterVersion: 1, filter };
const schemas = [
  { name: 'campaignCreateSchema', schema: campaignCreateSchema, valid: campaignBody },
  { name: 'campaignPatchSchema', schema: campaignPatchSchema, valid: { version: 1 } },
  { name: 'campaignActionBodySchema', schema: campaignActionBodySchema, valid: { version: 1 } },
  {
    name: 'campaignRejectSchema',
    schema: campaignRejectSchema,
    valid: { version: 1, reason: 'No' },
  },
  { name: 'campaignListQuerySchema', schema: campaignListQuerySchema, valid: {} },
  { name: 'campaignRecipientQuerySchema', schema: campaignRecipientQuerySchema, valid: {} },
  { name: 'segmentCreateSchema', schema: segmentCreateSchema, valid: segmentBody },
  { name: 'segmentPatchSchema', schema: segmentPatchSchema, valid: { version: 1 } },
  {
    name: 'segmentPreviewBodySchema',
    schema: segmentPreviewBodySchema,
    valid: { channelAccountId: ID, filterVersion: 1, filter },
  },
  { name: 'segmentListQuerySchema', schema: segmentListQuerySchema, valid: {} },
  { name: 'segmentFilterV1Schema', schema: segmentFilterV1Schema, valid: filter },
  { name: 'campaignSettingsSchema', schema: campaignSettingsSchema, valid: {} },
];
const objectSamples: Record<string, unknown>[] = [
  ...schemas.map(({ valid }) => valid),
  { kind: 'has_sale' },
  { kind: 'no_sale' },
  filter.sale,
  { kind: 'never' },
  filter.appointment,
];

// Inspect the public Zod v4 shape/options/unwrap/element APIs; def.type distinguishes containers.
interface InspectableSchema {
  readonly def: { type: string; catchall?: ZodType; in?: ZodType; out?: ZodType };
  readonly shape?: Record<string, ZodType>;
  readonly options?: readonly ZodType[];
  readonly element?: ZodType;
  unwrap?: () => ZodType;
}

function inspect(schema: ZodType, path: string, seen = new Set<ZodType>()): void {
  if (seen.has(schema)) return;
  seen.add(schema);
  const node = schema as unknown as InspectableSchema;
  if (node.def.type === 'object') {
    expect(node.shape, `${path}: object shape`).toBeDefined();
    const catchall = node.def.catchall as unknown as InspectableSchema | undefined;
    expect(catchall?.def.type, `${path}: strict object`).toBe('never');
    const valid = objectSamples.find((sample) => schema.safeParse(sample).success);
    expect(valid, `${path}: valid object fixture`).toBeDefined();
    expect(schema.safeParse({ ...valid, phones: ['0912345678'] }).success, path).toBe(false);
    for (const [key, child] of Object.entries(node.shape!)) {
      expect(key, `${path}.${key}: forbidden recipient input`).not.toMatch(FORBIDDEN_KEY);
      inspect(child, `${path}.${key}`, seen);
    }
  }
  if (node.def.type === 'union') {
    for (const [index, option] of (node.options ?? []).entries()) {
      inspect(option, `${path}.options[${index}]`, seen);
    }
  }
  if (node.unwrap) inspect(node.unwrap(), `${path}.unwrap`, seen);
  if (node.def.type === 'array' && node.element) inspect(node.element, `${path}[]`, seen);
  if (node.def.type === 'pipe') {
    if (node.def.in) inspect(node.def.in, `${path}.in`, seen);
    if (node.def.out) inspect(node.def.out, `${path}.out`, seen);
  }
}

describe('S6 recipient schema contract (pure)', () => {
  it.each(schemas)(
    '$name has no recipient identity keys and every object is strict',
    ({ name, schema, valid }) => {
      expect(schema.safeParse(valid).success, `${name}: valid root fixture`).toBe(true);
      inspect(schema, name);
    },
  );
});

// Keep DB/server imports inside this suite: selecting the pure suite must not need DB config or IO.
describe('S6 recipient HTTP contract', () => {
  let request: (method: string, url: string, body?: unknown) => Promise<Reply>;
  let codeOf: (reply: Reply) => string;
  let close: (() => Promise<void>) | undefined;
  let mounted: string[];
  let validCampaign: Record<string, unknown>;
  let validSegment: Record<string, unknown>;
  let validPreview: Record<string, unknown>;

  beforeAll(async () => {
    const [http, fixtures, database, ownerFixture, driver, ids] = await Promise.all([
      import('../support/session-http.js'),
      import('../support/permission-world.js'),
      import('../../src/platform/db/index.js'),
      import('../support/bare-tenant-fixture.js'),
      import('../support/permission-driver.js'),
      import('uuid'),
    ]);
    const { send } = await import('../support/http.js');
    const server = await http.startServer();
    close = async () => {
      await server.app.close();
      await database.closeDatabase();
    };
    mounted = driver.discover(server.app).map(({ route }) => route);
    codeOf = http.codeOf;
    // buildWorld already supplies a campaign-enabled subscription for tenant A.
    const { a, actors } = await fixtures.buildWorld(http.bindHost);
    const owner = actors.find(({ key }) => key === 'owner');
    if (!owner) throw new Error('FIXTURE_OWNER_MISSING');
    const { token } = await http.openSession(a.tenantId, owner.userId);
    request = (method, url, body) =>
      send(server.port, method, `${a.host}:${server.port}`, url, {
        body: body === undefined ? null : JSON.stringify(body),
        lines: [['authorization', `Bearer ${token}`]],
      });
    const accountId = ids.v7();
    await ownerFixture.asOwnerTenant(a.tenantId, (client) =>
      client.query(
        `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, session_state)
         VALUES ($1, $2, $3, 'zalo_personal', 'connected')`,
        [accountId, a.tenantId, a.q1],
      ),
    );
    validSegment = {
      name: `Recipient contract ${ids.v7()}`,
      branchId: a.q1,
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    };
    const segment = await request('POST', '/segments', validSegment);
    expect(codeOf(segment), segment.text).toBe('201');
    validCampaign = {
      ...campaignBody,
      branchId: a.q1,
      channelAccountId: accountId,
      segmentId: String(http.json(segment.text).id),
    };
    const campaign = await request('POST', '/campaigns', validCampaign);
    expect(codeOf(campaign), campaign.text).toBe('201');
    validPreview = {
      channelAccountId: accountId,
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    };
    const preview = await request('POST', '/segments/preview', validPreview);
    expect(codeOf(preview), preview.text).toBe('200');
  }, 180_000);

  afterAll(async () => {
    await close?.();
  });

  it.each(['phones', 'zaloIds', 'uids', 'customerIds', 'recipients'])(
    'rejects %s on campaign and segment creation',
    async (key) => {
      for (const [url, valid] of [
        ['/campaigns', validCampaign],
        ['/segments', validSegment],
      ] as const) {
        const reply = await request('POST', url, {
          ...valid,
          name: `Reject ${key}`,
          [key]: key === 'phones' ? ['0912345678'] : [ID],
        });
        expect(codeOf(reply), `${url}: ${key}: ${reply.text}`).toBe('400 BAD_REQUEST');
      }
    },
  );

  it('rejects phones on segment preview', async () => {
    const reply = await request('POST', '/segments/preview', {
      ...validPreview,
      phones: ['0912345678'],
    });
    expect(codeOf(reply), reply.text).toBe('400 BAD_REQUEST');
  });

  it('mounts no endpoint for supplying campaign recipients', () => {
    expect(
      mounted.filter((route) => /^(PUT|POST) \/campaigns\/:id\/recipients(?:\/|$)/.test(route)),
    ).toEqual([]);
  });
});
