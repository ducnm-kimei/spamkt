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
import * as shared from '@spamkt/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z, type ZodType } from 'zod';
import type { Reply } from '../support/http.js';

const ID = '01900000-0000-7000-8000-000000000001';
const FORBIDDEN_KEY =
  /phone|msisdn|zalo|uid|recipient|customerid|externalid|thread|import_?(?:ids?|batch_?id)/i;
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
  ...[1, 2, 5].map((step) => ({
    name: 'campaignRecipientQuerySchema',
    schema: campaignRecipientQuerySchema,
    valid: {
      step: String(step),
      enrollmentId: ID,
      status: 'skipped',
      reason: 'opted_out',
      limit: '50',
    },
  })),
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
// S7-06a: register every new input and every trigger/step arm; no new record exemptions.
const continuousTriggers = [
  { type: 'appointment_completed', serviceIds: null, delayMinutes: 60 },
  { type: 'birthday' },
  { type: 'new_customer', delayMinutes: 60 },
  { type: 'segment_entry' },
  { type: 'reactivation', inactiveDays: 60 },
  { type: 'package_expiring', daysBefore: 7 },
];
const continuousSteps = [
  { delayDays: 0, template: 'Chào {ten_khach}' },
  { delayDays: 60, template: 'Hẹn gặp tại {co_so}: {link_dat_lich}' },
];
const continuousConfigs = [
  ...[...continuousTriggers.slice(0, 3), continuousTriggers[5]].map((trigger) => ({
    kind: 'event',
    trigger,
  })),
  ...continuousTriggers.slice(0, 4).map((trigger) => ({ kind: 'drip', trigger })),
  { kind: 'reactivation', trigger: continuousTriggers[4] },
].map((entry) => ({
  ...entry,
  segmentId: ID,
  steps: entry.kind === 'drip' ? continuousSteps : [continuousSteps[0]],
  endsAt: '2030-02-01T02:00:00Z',
}));
const continuousSchemas = [
  ...continuousTriggers.map((valid) => ({ name: 'campaignTriggerSchema', valid })),
  ...continuousSteps.map((valid) => ({ name: 'campaignStepSchema', valid })),
  ...continuousConfigs.map((valid) => ({ name: 'campaignContinuousConfigSchema', valid })),
  ...continuousConfigs.map((config) => ({
    name: 'campaignContinuousCreateSchema',
    valid: { ...config, name: 'Continuous contract', branchId: ID, channelAccountId: ID },
  })),
  { name: 'campaignContinuousPatchSchema', valid: { version: 1 } },
  {
    name: 'campaignEligibilityPreviewBodySchema',
    valid: {
      branchId: ID,
      channelAccountId: ID,
      kind: 'reactivation',
      trigger: continuousTriggers[4],
    },
  },
  {
    name: 'campaignEligibilityPreviewBodySchema',
    valid: {
      branchId: ID,
      channelAccountId: ID,
      kind: 'drip',
      trigger: continuousTriggers[3],
      segmentId: ID,
    },
  },
  { name: 'campaignEnrollmentQuerySchema', valid: {} },
  {
    name: 'campaignEnrollmentQuerySchema',
    valid: { currentStep: '5', status: 'stopped', reason: 'opted_out', limit: '1' },
  },
];
const objectSamples: Record<string, unknown>[] = [
  ...schemas.map(({ valid }) => valid),
  ...continuousSchemas.map(({ valid }) => valid),
  ...continuousTriggers,
  ...continuousSteps,
  { kind: 'has_sale' },
  { kind: 'no_sale' },
  filter.sale,
  { kind: 'never' },
  filter.appointment,
  {
    messageFirst: true,
    includeOpenConversations: false,
    includeRecentContacts: false,
    lookupUnknown: true,
  },
];
const SAFE_LEAF_TYPES = new Set(['string', 'number', 'boolean', 'literal', 'enum', 'never']);
// segment-filter.ts:119 uses a raw record only for these three versioned filter envelopes.
// SegmentService.validFilter and SegmentPreviewService parse it with segmentFilterV1Schema,
// whose strict object/union shapes are inspected separately above and exercised over HTTP below.
// Match both the exact path and schema instance; no other record gets this exception.
const FILTER_RECORDS = new Map<string, ZodType>([
  ['segmentCreateSchema.filter', segmentCreateSchema.shape.filter],
  ['segmentPatchSchema.filter.unwrap', segmentPatchSchema.shape.filter.unwrap()],
  ['segmentPreviewBodySchema.filter.unwrap', segmentPreviewBodySchema.shape.filter.unwrap()],
]);

// Inspect the public Zod v4 shape/options/unwrap/element APIs; def.type distinguishes containers.
interface InspectableSchema {
  readonly def: { type: string; catchall?: ZodType; in?: ZodType; out?: ZodType };
  readonly shape?: Record<string, ZodType>;
  readonly options?: readonly ZodType[];
  readonly element?: ZodType;
  unwrap?: () => ZodType;
}

function inspect(schema: ZodType, path: string, ancestors = new Set<ZodType>()): void {
  const node = schema as unknown as InspectableSchema;
  if (SAFE_LEAF_TYPES.has(node.def.type)) return;
  if (ancestors.has(schema)) throw new Error(`Recursive schema at ${path}`);
  // Track ancestors, not all visited nodes: a shared record must be checked at every use site.
  const next = new Set(ancestors).add(schema);
  if (node.def.type === 'object') {
    expect(node.shape, `${path}: object shape`).toBeDefined();
    const catchall = node.def.catchall as unknown as InspectableSchema | undefined;
    expect(catchall?.def.type, `${path}: strict object`).toBe('never');
    const valid = objectSamples.find((sample) => schema.safeParse(sample).success);
    expect(valid, `${path}: valid object fixture`).toBeDefined();
    expect(schema.safeParse({ ...valid, phones: ['0912345678'] }).success, path).toBe(false);
    for (const [key, child] of Object.entries(node.shape!)) {
      expect(key, `${path}.${key}: forbidden recipient input`).not.toMatch(FORBIDDEN_KEY);
      inspect(child, `${path}.${key}`, next);
    }
    return;
  }
  if (node.def.type === 'union') {
    if (!node.options?.length) throw new Error(`Missing union options at ${path}`);
    for (const [index, option] of node.options.entries()) {
      inspect(option, `${path}.options[${index}]`, next);
    }
    return;
  }
  if (['optional', 'nullable', 'default'].includes(node.def.type)) {
    if (!node.unwrap) throw new Error(`Missing unwrap for ${node.def.type} at ${path}`);
    inspect(node.unwrap(), `${path}.unwrap`, next);
    return;
  }
  if (node.def.type === 'array') {
    if (!node.element) throw new Error(`Missing array element at ${path}`);
    inspect(node.element, `${path}[]`, next);
    return;
  }
  if (node.def.type === 'pipe') {
    if (!node.def.in || !node.def.out) throw new Error(`Incomplete pipe at ${path}`);
    inspect(node.def.in, `${path}.in`, next);
    inspect(node.def.out, `${path}.out`, next);
    return;
  }
  if (node.def.type === 'transform' && path.endsWith('.out')) {
    // Output transforms (trimmed campaign names/reasons) follow an inspected pipe input.
    // A standalone transform accepting arbitrary input is deliberately not allowed.
    return;
  }
  if (node.def.type === 'record') {
    if (FILTER_RECORDS.get(path) !== schema) throw new Error(`Unapproved record at ${path}`);
    return;
  }
  throw new Error(`Unhandled schema type ${node.def.type} at ${path}`);
}

describe('S6 recipient schema contract (pure)', () => {
  it.each([
    { type: 'record', schema: z.record(z.string(), z.unknown()) },
    { type: 'unknown', schema: z.unknown() },
    { type: 'any', schema: z.any() },
    { type: 'map', schema: z.map(z.string(), z.string()) },
  ])('fails closed on an unapproved $type node', ({ schema }) => {
    expect(() => inspect(schema, 'unapproved')).toThrow();
  });

  it('does not allow an arbitrary record just because its path names an approved filter', () => {
    expect(() =>
      inspect(z.record(z.string(), z.unknown()), 'segmentCreateSchema.filter'),
    ).toThrow();
  });

  it.each(schemas)(
    '$name has no recipient identity keys and every object is strict',
    ({ name, schema, valid }) => {
      expect(schema.safeParse(valid).success, `${name}: valid root fixture`).toBe(true);
      inspect(schema, name);
    },
  );

  it.each(continuousSchemas)(
    '$name has strict inspectable objects and no caller-supplied identities',
    ({ name, valid }) => {
      // The barrel exists today; absent future exports fail an assertion, not an import.
      const schema = (shared as unknown as Record<string, ZodType | undefined>)[name];
      expect(schema, `${name}: shared export`).toBeDefined();
      expect(schema!.safeParse(valid).success, `${name}: valid root fixture`).toBe(true);
      inspect(schema!, name);
    },
  );

  it.each([
    'importId',
    'importIds',
    'importBatchId',
    'import_id',
    'import_batch_id',
    'phones',
    'phone',
    'zaloIds',
    'uids',
    'customerIds',
    'customers',
    'recipients',
  ])('rejects selector %s in both read queries without permitting nested objects', (key) => {
    const queries = [
      { schema: campaignRecipientQuerySchema, valid: { step: '2', enrollmentId: ID } },
      { schema: shared.campaignEnrollmentQuerySchema, valid: { currentStep: '2' } },
    ];
    for (const { schema, valid } of queries) {
      expect(schema.safeParse(valid).success).toBe(true);
      for (const value of [ID, [ID], { ids: [ID] }])
        expect(schema.safeParse({ ...valid, [key]: value }).success).toBe(false);
      expect(schema.safeParse({ ...valid, filter: { [key]: [ID] } }).success).toBe(false);
    }
  });

  it.each(['0', '6', '1.5', 'bad', ['1', '2'], { value: 2 }].map((step) => ({ step })))(
    'rejects an invalid recipient step %#',
    ({ step }) => {
      expect(campaignRecipientQuerySchema.safeParse({ step }).success).toBe(false);
    },
  );

  it('rejects an invalid enrollment ID and does not accept baseline as a public enrollment filter', () => {
    expect(campaignRecipientQuerySchema.safeParse({ enrollmentId: 'bad-id' }).success).toBe(false);
    expect(shared.campaignEnrollmentQuerySchema.safeParse({ status: 'excluded' }).success).toBe(
      false,
    );
    expect(shared.campaignEnrollmentQuerySchema.safeParse({ reason: 'baseline' }).success).toBe(
      false,
    );
  });
});

// Keep DB/server imports inside this suite: selecting the pure suite must not need DB config or IO.
describe('S6 recipient HTTP contract', () => {
  let request: (method: string, url: string, body?: unknown) => Promise<Reply>;
  let codeOf: (reply: Reply) => string;
  let json: (text: string) => Record<string, unknown>;
  let close: (() => Promise<void>) | undefined;
  let mounted: string[];
  let spec: import('@nestjs/swagger').OpenAPIObject;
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
    const { SwaggerModule, DocumentBuilder } = await import('@nestjs/swagger');
    spec = SwaggerModule.createDocument(server.app, new DocumentBuilder().build());
    codeOf = http.codeOf;
    json = http.json;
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

  it.each(['phones', 'zaloIds', 'uids', 'customerIds', 'recipients'])(
    'rejects nested filter.%s on create, patch and preview, with valid-filter controls',
    async (key) => {
      const validFilter = { tiers: ['vip'] };
      const invalidFilter = {
        ...validFilter,
        [key]: key === 'phones' ? ['0912345678'] : [ID],
      };
      // segment.service.ts:26-29 (create:106, patch:122) and
      // segment-preview.service.ts:53-54 map invalid versioned filters to 400 BAD_REQUEST.
      const create = await request('POST', '/segments', {
        ...validSegment,
        name: `Nested ${key}`,
        filter: invalidFilter,
      });
      expect(codeOf(create), create.text).toBe('400 BAD_REQUEST');
      const createControl = await request('POST', '/segments', {
        ...validSegment,
        name: `Control ${key}`,
        filter: validFilter,
      });
      expect(codeOf(createControl), createControl.text).toBe('201');
      const segment = json(createControl.text);
      const patchBody = { version: Number(segment.version), filterVersion: 1 };
      const patchUrl = `/segments/${String(segment.id)}`;
      const patch = await request('PATCH', patchUrl, { ...patchBody, filter: invalidFilter });
      expect(codeOf(patch), patch.text).toBe('400 BAD_REQUEST');
      // The unchanged version also proves that rejecting the invalid filter did not write it.
      const patchControl = await request('PATCH', patchUrl, { ...patchBody, filter: validFilter });
      expect(codeOf(patchControl), patchControl.text).toBe('200');
      expect(json(patchControl.text).filter).toEqual(validFilter);
      const preview = await request('POST', '/segments/preview', {
        ...validPreview,
        filter: invalidFilter,
      });
      expect(codeOf(preview), preview.text).toBe('400 BAD_REQUEST');
      const previewControl = await request('POST', '/segments/preview', {
        ...validPreview,
        filter: validFilter,
      });
      expect(codeOf(previewControl), previewControl.text).toBe('200');
    },
  );

  it('mounts no endpoint for supplying campaign recipients', () => {
    expect(
      mounted.filter((route) => /^(PUT|POST) \/campaigns\/:id\/recipients(?:\/|$)/.test(route)),
    ).toEqual([]);
  });

  it('publishes recipient step/enrollment metadata with the enrollment route mounted (S7-06g)', () => {
    const operation = spec.paths['/campaigns/{id}/recipients']?.get;
    expect(operation).toBeDefined();
    const parameters = operation!.parameters ?? [];
    const step = parameters.find((p) => 'name' in p && p.name === 'step');
    const enrollment = parameters.find((p) => 'name' in p && p.name === 'enrollmentId');
    expect(step).toMatchObject({
      in: 'query',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 5 },
    });
    expect(enrollment).toMatchObject({
      in: 'query',
      required: false,
      schema: { type: 'string', format: 'uuid' },
    });
    const dto = spec.components?.schemas?.['CampaignRecipientDto'];
    expect(dto).toBeDefined();
    if (!dto || !('properties' in dto)) throw new Error('RECIPIENT_DTO_PROPERTIES_MISSING');
    expect(dto.properties?.['enrollmentId']).toMatchObject({
      type: 'string',
      format: 'uuid',
      nullable: true,
    });
    expect(dto.properties?.['stepNo']).toMatchObject({ type: 'integer', minimum: 1, maximum: 5 });
    for (const key of ['dueAt', 'repliedAt'])
      expect(dto.properties?.[key]).toMatchObject({
        type: 'string',
        format: 'date-time',
        nullable: true,
      });
    expect(mounted.some((route) => /\/campaigns\/:id\/enrollments(?:\/|$)/.test(route))).toBe(true);
    expect(spec.paths['/campaigns/{id}/enrollments']).toBeDefined();
  });
});
