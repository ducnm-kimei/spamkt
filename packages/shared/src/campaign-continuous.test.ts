// S7-06a: pure configuration contracts; valid shapes do not enable continuous producers.
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ZodType } from 'zod';
import * as shared from './index.ts';

const ID = '0190a000-0000-7000-8000-00000000000a';
const ID2 = '0190a000-0000-7000-8000-00000000000b';
const DAY = 86_400_000;
const ACTIVATION = Date.parse('2030-01-01T02:00:00Z');
const clock = { activationAt: ACTIVATION, startsAt: ACTIVATION };
const iso = (ms: number) => new Date(ms).toISOString();
const step = { delayDays: 0, template: 'Chào {ten_khach} tại {co_so}: {link_dat_lich}' };
const appointment = { type: 'appointment_completed', serviceIds: null, delayMinutes: 60 };
const config = (overrides: Record<string, unknown> = {}) => ({
  kind: 'event',
  trigger: appointment,
  steps: [step],
  endsAt: iso(ACTIVATION + DAY),
  ...overrides,
});
const create = (overrides: Record<string, unknown> = {}) => ({
  ...config(),
  name: 'Chăm sóc sau dịch vụ',
  branchId: ID,
  channelAccountId: ID,
  ...overrides,
});
const supported = [
  { kind: 'event', trigger: appointment },
  { kind: 'event', trigger: { type: 'birthday' } },
  { kind: 'event', trigger: { type: 'new_customer', delayMinutes: 60 } },
  { kind: 'drip', trigger: appointment },
  { kind: 'drip', trigger: { type: 'birthday' } },
  { kind: 'drip', trigger: { type: 'new_customer', delayMinutes: 60 } },
  { kind: 'drip', trigger: { type: 'segment_entry' }, segmentId: ID },
  { kind: 'reactivation', trigger: { type: 'reactivation' } },
];

// Only the existing barrel is imported. Missing future exports fail a normal assertion,
// before any invocation, rather than failing module resolution during the RED handoff.
interface ContinuousExports {
  campaignTriggerSchema: ZodType;
  campaignStepSchema: ZodType;
  campaignContinuousConfigSchema: ZodType;
  campaignContinuousCreateSchema: ZodType;
  campaignContinuousPatchSchema: ZodType;
  campaignEligibilityPreviewBodySchema: ZodType;
  campaignEnrollmentQuerySchema: ZodType;
  campaignEligibilityPreviewDtoSchema: ZodType;
  campaignEnrollmentDtoSchema: ZodType;
  validateCampaignEligibilityPreview: (
    input: unknown,
  ) => { ok: true; body: unknown } | { ok: false; code: 'BAD_REQUEST' | 'TRIGGER_INVALID' };
  validateCampaignContinuousConfig: (
    input: unknown,
    clock: { activationAt: number; startsAt: number },
  ) => { ok: true; config: unknown } | { ok: false; code: string };
  ENABLED_CONTINUOUS_TRIGGERS: readonly string[];
  isCampaignTriggerAvailable: (type: string) => boolean;
  isCampaignKindAvailable: (kind: string, trigger?: unknown) => boolean;
  CAMPAIGN_PREVIEW_REASONS: readonly string[];
}

function contract<K extends keyof ContinuousExports>(name: K): ContinuousExports[K] {
  const value = (shared as unknown as Partial<ContinuousExports>)[name];
  expect(value, `${name} must be exported from @spamkt/shared`).toBeDefined();
  return value!;
}

function validate(input: unknown, at = clock) {
  const validator = contract('validateCampaignContinuousConfig');
  expect(validator).toBeTypeOf('function');
  return validator(input, at);
}

const succeeds = (input: unknown) => expect(validate(input)).toMatchObject({ ok: true });
const fails = (input: unknown, code: string) =>
  expect(validate(input)).toEqual({ ok: false, code });

describe('continuous configuration shapes and stable semantic errors', () => {
  it.each(supported)('accepts complete $kind / $trigger.type configuration', (entry) => {
    const body = config({ ...entry, steps: entry.kind === 'drip' ? [step, step] : [step] });
    succeeds(body);
    expect(contract('campaignContinuousConfigSchema').safeParse(body).success).toBe(true);
    expect(contract('campaignContinuousCreateSchema').safeParse(create(body)).success).toBe(true);
  });

  it('normalizes the default reactivation inactivity to 60 days', () => {
    const result = validate(config({ kind: 'reactivation', trigger: { type: 'reactivation' } }));
    expect(result).toMatchObject({
      ok: true,
      config: { trigger: { type: 'reactivation', inactiveDays: 60 } },
    });
    expect(contract('campaignTriggerSchema').parse({ type: 'reactivation' })).toEqual({
      type: 'reactivation',
      inactiveDays: 60,
    });
  });

  it.each([
    ['appointment_completed', 59, false],
    ['appointment_completed', 60, true],
    ['appointment_completed', 61, true],
    ['appointment_completed', 43199, true],
    ['appointment_completed', 43200, true],
    ['appointment_completed', 43201, false],
    ['appointment_completed', 60.5, false],
    ['new_customer', 59, false],
    ['new_customer', 60, true],
    ['new_customer', 61, true],
    ['new_customer', 10079, true],
    ['new_customer', 10080, true],
    ['new_customer', 10081, false],
    ['new_customer', 60.5, false],
  ] as const)('%s delay %s has validity %s', (type, delayMinutes, valid) => {
    const trigger = {
      type,
      delayMinutes,
      ...(type === 'appointment_completed' ? { serviceIds: null } : {}),
    };
    for (const kind of ['event', 'drip']) {
      const body = config({ kind, trigger, steps: kind === 'drip' ? [step, step] : [step] });
      if (valid) succeeds(body);
      else fails(body, 'TRIGGER_INVALID');
    }
  });

  it.each([
    [29, false],
    [30, true],
    [365, true],
    [366, false],
    [60.5, false],
  ] as const)('reactivation inactiveDays %s has validity %s', (inactiveDays, valid) => {
    const body = config({ kind: 'reactivation', trigger: { type: 'reactivation', inactiveDays } });
    if (valid) succeeds(body);
    else fails(body, 'TRIGGER_INVALID');
  });

  it('accepts null or 1–50 distinct UUID services, rejecting empty, duplicate and invalid lists', () => {
    const ids = Array.from(
      { length: 51 },
      (_, i) => `0190a000-0000-7000-8000-${(i + 1).toString(16).padStart(12, '0')}`,
    );
    for (const serviceIds of [null, [ID], ids.slice(0, 50)]) {
      succeeds(config({ trigger: { ...appointment, serviceIds } }));
    }
    for (const serviceIds of [
      [],
      ids,
      [ID, ID],
      [ID, ID.toUpperCase()],
      ['not-a-uuid'],
      undefined,
    ]) {
      fails(config({ trigger: { ...appointment, serviceIds } }), 'TRIGGER_INVALID');
    }
  });

  it.each([
    ['event', { type: 'segment_entry' }],
    ['event', { type: 'reactivation' }],
    ['drip', { type: 'reactivation' }],
    ['reactivation', appointment],
    ['reactivation', { type: 'birthday' }],
    ['reactivation', { type: 'new_customer', delayMinutes: 60 }],
    ['reactivation', { type: 'segment_entry' }],
    ['broadcast', appointment],
    ['unknown', { type: 'birthday' }],
  ])('rejects incompatible kind %s / %j', (kind, trigger) => {
    fails(
      config({ kind, trigger, segmentId: ID, steps: kind === 'drip' ? [step, step] : [step] }),
      'TRIGGER_INVALID',
    );
  });

  it.each([
    undefined,
    null,
    {},
    { type: 'unknown' },
    { type: 'appointment_completed', serviceIds: null },
    { type: 'new_customer' },
    { type: 'new_customer', delayMinutes: '60' },
    { type: 'reactivation', inactiveDays: null },
  ])('rejects invalid trigger shape %j', (trigger) => {
    fails(config({ trigger }), 'TRIGGER_INVALID');
  });

  it.each([undefined, null])('requires a segment for segment_entry: %s', (segmentId) => {
    fails(
      config({ kind: 'drip', trigger: { type: 'segment_entry' }, segmentId, steps: [step, step] }),
      'TRIGGER_INVALID',
    );
  });

  it.each([undefined, null, ID])(
    'allows other trigger kinds to omit, clear or set segment: %s',
    (segmentId) => {
      for (const entry of supported.filter(({ trigger }) => trigger.type !== 'segment_entry')) {
        succeeds(
          config({ ...entry, segmentId, steps: entry.kind === 'drip' ? [step, step] : [step] }),
        );
      }
    },
  );

  it.each([
    [0, false],
    [1, false],
    [2, true],
    [5, true],
    [6, false],
  ] as const)('drip step count %s has validity %s', (count, valid) => {
    const body = config({ kind: 'drip', steps: Array.from({ length: count }, () => step) });
    if (valid) succeeds(body);
    else fails(body, 'STEPS_INVALID');
  });

  it.each([
    [-1, false],
    [0, true],
    [60, true],
    [61, false],
    [0.5, false],
  ] as const)('drip delayDays %s has validity %s', (delayDays, valid) => {
    const body = config({ kind: 'drip', steps: [step, { ...step, delayDays }] });
    if (valid) succeeds(body);
    else fails(body, 'STEPS_INVALID');
  });

  it.each(['event', 'reactivation'])('%s requires exactly one step with zero delay', (kind) => {
    const trigger = kind === 'event' ? appointment : { type: 'reactivation' };
    succeeds(config({ kind, trigger }));
    for (const steps of [
      [],
      [step, step],
      [{ ...step, delayDays: 1 }],
      [{ ...step, delayDays: -1 }],
    ]) {
      fails(config({ kind, trigger, steps }), 'STEPS_INVALID');
    }
  });

  it.each([
    { steps: undefined },
    { steps: null },
    { steps: {} },
    { steps: [null] },
    { steps: [{}] },
    { steps: [{ template: 'Chào' }] },
    { steps: [{ delayDays: 0 }] },
    { steps: [{ ...step, delayDays: '0' }] },
    { steps: [{ ...step, template: 42 }] },
  ])('maps malformed steps $steps to STEPS_INVALID', ({ steps }) => {
    fails(config({ steps }), 'STEPS_INVALID');
  });

  it.each([
    '',
    '   ',
    '\u200B',
    '{unknown}',
    '{ten_khach',
    'x'.repeat(1001),
    'a\u0000',
    '\uD800',
    'Gọi 0912345678',
    '{link_dat_lich}'.repeat(13),
  ])('maps bad step text %j to TEMPLATE_INVALID', (template) => {
    fails(config({ steps: [{ ...step, template }] }), 'TEMPLATE_INVALID');
    fails(config({ kind: 'drip', steps: [step, { ...step, template }] }), 'TEMPLATE_INVALID');
  });

  it.each(['x'.repeat(1000), '🌸'.repeat(1000), '{link_dat_lich}'.repeat(12)])(
    'accepts template character/render limits (%#)',
    (template) => succeeds(config({ steps: [{ ...step, template }] })),
  );

  it('rejects aggregate drip steps that exceed the campaigns.steps JSON byte limit', () => {
    const oversizedSteps = Array.from({ length: 5 }, (_, delayDays) => ({
      delayDays,
      template: '🌸'.repeat(1000),
    }));
    fails(config({ kind: 'drip', steps: oversizedSteps }), 'STEPS_INVALID');
    expect(
      contract('campaignContinuousPatchSchema').safeParse({ version: 1, steps: oversizedSteps })
        .success,
    ).toBe(false);
  });

  it.each([
    [undefined, 'END_DATE_REQUIRED'],
    [null, 'END_DATE_REQUIRED'],
    ['', 'END_DATE_INVALID'],
    ['not-an-instant', 'END_DATE_INVALID'],
    ['2030-02-30T02:00:00Z', 'END_DATE_INVALID'],
    ['2030-01-02T02:00:00', 'END_DATE_INVALID'],
    [ACTIVATION + DAY, 'END_DATE_INVALID'],
    [iso(ACTIVATION - 1), 'END_DATE_INVALID'],
    [iso(ACTIVATION), 'END_DATE_INVALID'],
    [iso(ACTIVATION + 90 * DAY + 1), 'END_DATE_INVALID'],
  ] as const)('maps endsAt %s to %s', (endsAt, code) => fails(config({ endsAt }), code));

  it('distinguishes an absent end from malformed input and includes the exact 90-day bound', () => {
    const missing: Record<string, unknown> = config();
    delete missing.endsAt;
    fails(missing, 'END_DATE_REQUIRED');
    succeeds(config({ endsAt: iso(ACTIVATION + 1) }));
    succeeds(config({ endsAt: iso(ACTIVATION + 90 * DAY) }));
    succeeds(config({ endsAt: '2030-01-02T09:00:00+07:00' }));
    const laterStart = { activationAt: ACTIVATION, startsAt: ACTIVATION + DAY };
    expect(validate(config(), laterStart)).toEqual({ ok: false, code: 'END_DATE_INVALID' });
    expect(validate(config({ endsAt: iso(ACTIVATION + 90 * DAY + 1) }), laterStart)).toEqual({
      ok: false,
      code: 'END_DATE_INVALID',
    });
    const laterActivation = { activationAt: ACTIVATION + DAY, startsAt: ACTIVATION };
    expect(validate(config(), laterActivation)).toEqual({ ok: false, code: 'END_DATE_INVALID' });
  });

  it('uses only the explicit activation/start clock', () => {
    const now = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('implicit clock');
    });
    try {
      succeeds(config());
    } finally {
      now.mockRestore();
    }
  });

  it.each(['TRIGGER_INVALID', 'STEPS_INVALID', 'END_DATE_REQUIRED', 'END_DATE_INVALID'])(
    'exports the stable semantic code %s',
    (code) => expect(shared.CAMPAIGN_ERROR_CODES).toHaveProperty(code, code),
  );
});

describe('strict continuous request bodies', () => {
  it('requires the complete create identity and configuration, with a trimmed bounded name', () => {
    const schema = contract('campaignContinuousCreateSchema');
    expect(schema.parse(create({ name: '  Chăm sóc  ' }))).toMatchObject({ name: 'Chăm sóc' });
    for (const key of [
      'name',
      'branchId',
      'channelAccountId',
      'kind',
      'trigger',
      'steps',
      'endsAt',
    ]) {
      const body: Record<string, unknown> = create();
      delete body[key];
      expect(schema.safeParse(body).success, `missing ${key}`).toBe(false);
    }
    for (const name of ['', ' ', 'x'.repeat(121), 'a\u0000', '\uD800']) {
      expect(schema.safeParse(create({ name })).success).toBe(false);
    }
    expect(schema.safeParse(create({ name: 'x'.repeat(120) })).success).toBe(true);
    for (const key of ['branchId', 'channelAccountId', 'segmentId']) {
      expect(schema.safeParse(create({ [key]: 'not-a-uuid' })).success).toBe(false);
    }
  });

  it.each([
    'startsAt',
    'approvedAt',
    'approvedBy',
    'status',
    'filterSnapshot',
    'filterVersion',
    'rulesSnapshot',
    'createdBy',
    'tenantId',
    'template',
    'version',
  ])('rejects server-owned or broadcast-only create input %s', (key) => {
    expect(
      contract('campaignContinuousCreateSchema').safeParse(create({ [key]: null })).success,
    ).toBe(false);
  });

  it('patch accepts only version and editable values, deferring merged kind validation', () => {
    const schema = contract('campaignContinuousPatchSchema');
    expect(schema.parse({ version: 1 })).toEqual({ version: 1 });
    for (const fields of [
      { name: 'Tên mới' },
      { segmentId: null },
      { segmentId: ID },
      { trigger: { type: 'segment_entry' } },
      { steps: [step, { ...step, delayDays: 60 }] },
      { endsAt: iso(ACTIVATION + 90 * DAY) },
    ]) {
      expect(schema.safeParse({ version: 1, ...fields }).success).toBe(true);
    }
    for (const version of [undefined, 0, 1.5, 2147483648, '1']) {
      expect(schema.safeParse({ version }).success).toBe(false);
    }
    for (const key of [
      'id',
      'tenantId',
      'branchId',
      'channelAccountId',
      'kind',
      'createdBy',
      'startsAt',
      'approvedAt',
      'status',
      'rulesSnapshot',
      'filterSnapshot',
      'template',
    ]) {
      expect(schema.safeParse({ version: 1, [key]: ID }).success, key).toBe(false);
    }
  });

  it.each([
    'phones',
    'phone',
    'zaloIds',
    'uids',
    'customerIds',
    'recipients',
    'importId',
    'importIds',
    'filter',
    'extra',
  ])('rejects selector/unknown key %s at every configuration nesting', (key) => {
    const extra = { [key]: [ID] };
    for (const body of [
      config(extra),
      config({ trigger: { ...appointment, ...extra } }),
      config({ steps: [{ ...step, ...extra }] }),
      config({ kind: 'drip', steps: [step, { ...step, ...extra }] }),
    ]) {
      fails(body, 'BAD_REQUEST');
    }
    for (const body of [
      create(extra),
      create({ trigger: { ...appointment, ...extra } }),
      create({ steps: [{ ...step, ...extra }] }),
    ]) {
      expect(contract('campaignContinuousCreateSchema').safeParse(body).success).toBe(false);
    }
    for (const body of [
      { version: 1, ...extra },
      { version: 1, trigger: { ...appointment, ...extra } },
      { version: 1, steps: [{ ...step, ...extra }] },
    ]) {
      expect(contract('campaignContinuousPatchSchema').safeParse(body).success).toBe(false);
    }
    expect(contract('campaignTriggerSchema').safeParse({ ...appointment, ...extra }).success).toBe(
      false,
    );
    expect(contract('campaignStepSchema').safeParse({ ...step, ...extra }).success).toBe(false);
  });

  it('preserves the legacy broadcast request bodies', () => {
    const broadcast = {
      name: 'Broadcast',
      branchId: ID,
      channelAccountId: ID,
      segmentId: ID,
      template: 'Chào',
      startsAt: null,
    };
    expect(shared.campaignCreateSchema.safeParse(broadcast).success).toBe(true);
    expect(
      shared.campaignPatchSchema.safeParse({ version: 1, startsAt: null, template: 'Chào' })
        .success,
    ).toBe(true);
    expect(shared.campaignCreateSchema.safeParse(create()).success).toBe(false);
    expect(shared.campaignPatchSchema.safeParse({ version: 1, trigger: appointment }).success).toBe(
      false,
    );
  });
});

describe('code-owned rollout gates', () => {
  it('freezes the trigger allowlist, enables daily producers and keeps broadcast available', () => {
    const enabled = contract('ENABLED_CONTINUOUS_TRIGGERS');
    expect(enabled).toEqual(expect.arrayContaining(['birthday', 'segment_entry', 'reactivation']));
    expect(Object.isFrozen(enabled)).toBe(true);
    expect(contract('isCampaignKindAvailable')('broadcast')).toBe(true);
    for (const kind of ['event', 'drip', 'reactivation']) {
      expect(contract('isCampaignKindAvailable')(kind)).toBe(
        supported.some((entry) => entry.kind === kind && enabled.includes(entry.trigger.type)),
      );
    }
    expect(contract('isCampaignKindAvailable')('unknown')).toBe(false);
    expect(contract('isCampaignTriggerAvailable')('unknown')).toBe(false);
  });

  it.each(shared.ENABLED_CONTINUOUS_TRIGGERS)('makes merged producer %s available', (type) => {
    expect(contract('isCampaignTriggerAvailable')(type)).toBe(true);
    for (const { kind, trigger } of supported.filter((entry) => entry.trigger.type === type)) {
      expect(contract('isCampaignKindAvailable')(kind, trigger)).toBe(true);
    }
  });

  it.each(supported)(
    'matches the allowlist for $kind / $trigger.type, including its unavailable complement',
    ({ kind, trigger }) => {
      const enabled = shared.ENABLED_CONTINUOUS_TRIGGERS.some((type) => type === trigger.type);
      expect(contract('campaignTriggerSchema').safeParse(trigger).success).toBe(true);
      expect(contract('isCampaignTriggerAvailable')(trigger.type)).toBe(enabled);
      expect(contract('isCampaignKindAvailable')(kind, trigger)).toBe(enabled);
    },
  );

  it.each([
    ['reactivation', { type: 'birthday' }],
    ['event', { type: 'segment_entry' }],
    ['drip', { type: 'reactivation' }],
  ])('keeps incompatible %s / %j unavailable', (kind, trigger) => {
    expect(contract('isCampaignKindAvailable')(kind as string, trigger)).toBe(false);
  });
});

describe('eligibility preview contract', () => {
  const reactivation = {
    branchId: ID,
    channelAccountId: ID,
    kind: 'reactivation',
    trigger: { type: 'reactivation' },
  };
  const entry = {
    branchId: ID,
    channelAccountId: ID,
    kind: 'drip',
    trigger: { type: 'segment_entry' },
    segmentId: ID,
  };

  it.each([
    reactivation,
    { ...reactivation, segmentId: ID },
    entry,
    { ...entry, channelAccountId: undefined, channelAccountIds: [ID, ID2] },
  ])('accepts supported preview shape %j', (body) => {
    expect(contract('campaignEligibilityPreviewBodySchema').safeParse(body).success).toBe(true);
  });

  it('validates read-only previews without changing producer availability', () => {
    const enabled = [...shared.ENABLED_CONTINUOUS_TRIGGERS];
    const result = contract('validateCampaignEligibilityPreview')(reactivation);
    expect(result).toEqual({
      ok: true,
      body: { ...reactivation, trigger: { type: 'reactivation', inactiveDays: 60 } },
    });
    expect(contract('validateCampaignEligibilityPreview')(entry)).toEqual({
      ok: true,
      body: entry,
    });
    expect(contract('ENABLED_CONTINUOUS_TRIGGERS')).toEqual(enabled);
  });

  it.each([
    [null, 'BAD_REQUEST'],
    [{ ...reactivation, branchId: 'invalid' }, 'BAD_REQUEST'],
    [{ ...reactivation, channelAccountId: undefined }, 'BAD_REQUEST'],
    [{ ...reactivation, channelAccountIds: [ID] }, 'BAD_REQUEST'],
    [{ ...reactivation, channelAccountId: undefined, channelAccountIds: [] }, 'BAD_REQUEST'],
    [{ ...reactivation, channelAccountId: undefined, channelAccountIds: [ID, ID] }, 'BAD_REQUEST'],
    [{ ...reactivation, kind: 'event', trigger: { type: 'birthday' } }, 'TRIGGER_INVALID'],
    [{ ...entry, trigger: appointment }, 'TRIGGER_INVALID'],
    [{ ...entry, trigger: { type: 'new_customer', delayMinutes: 60 } }, 'TRIGGER_INVALID'],
    [{ ...entry, segmentId: null }, 'TRIGGER_INVALID'],
    [{ ...reactivation, trigger: { type: 'reactivation', inactiveDays: 29 } }, 'TRIGGER_INVALID'],
    [{ ...reactivation, kind: 'unknown', source: { importId: ID } }, 'BAD_REQUEST'],
    [
      { ...reactivation, trigger: { type: 'reactivation', inactiveDays: 29, phone: ID } },
      'BAD_REQUEST',
    ],
    [{ ...entry, trigger: { ...appointment, importId: ID } }, 'BAD_REQUEST'],
    [
      { ...entry, trigger: { type: 'new_customer', delayMinutes: 60, importId: ID } },
      'BAD_REQUEST',
    ],
  ] as const)('maps read-only preview error %# to %s', (input, code) => {
    expect(contract('validateCampaignEligibilityPreview')(input)).toEqual({ ok: false, code });
  });

  it.each([
    { ...entry, segmentId: undefined },
    { ...entry, segmentId: null },
    { ...entry, kind: 'event' },
    { ...entry, trigger: { type: 'birthday' } },
    { ...entry, trigger: appointment },
    { ...reactivation, trigger: { type: 'reactivation', inactiveDays: 29 } },
    { ...reactivation, branchId: undefined },
    { ...reactivation, channelAccountId: undefined },
    { ...reactivation, channelAccountIds: [ID] },
  ])('rejects invalid preview shape %j', (body) => {
    expect(contract('campaignEligibilityPreviewBodySchema').safeParse(body).success).toBe(false);
  });

  it.each([
    'phones',
    'phone',
    'zaloIds',
    'customerIds',
    'recipients',
    'importId',
    'importIds',
    'source',
    'sourceKey',
    'source_key',
    'birthDate',
    'dateOfBirth',
    'filter',
    'filterVersion',
    'activate',
    'activationAt',
    'startsAt',
    'endsAt',
    'steps',
    'now',
    'extra',
  ])('rejects preview selector %s at root and in either trigger', (key) => {
    for (const body of [reactivation, entry]) {
      const schema = contract('campaignEligibilityPreviewBodySchema');
      expect(schema.safeParse({ ...body, [key]: [ID] }).success).toBe(false);
      expect(schema.safeParse({ ...body, trigger: { ...body.trigger, [key]: [ID] } }).success).toBe(
        false,
      );
    }
  });

  it('evaluates frequency_cap in its own reasons without altering S6 reasons or recipient statuses', () => {
    expect(shared.SEGMENT_PREVIEW_REASONS).toEqual([
      'no_thread',
      'opted_out',
      'open_conversation',
      'recent_contact',
    ]);
    expect(contract('CAMPAIGN_PREVIEW_REASONS')).toEqual([
      'no_thread',
      'opted_out',
      'open_conversation',
      'recent_contact',
      'frequency_cap',
    ]);
    expect(shared.CAMPAIGN_RECIPIENT_STATUSES).toEqual([
      'pending',
      'queued',
      'sent',
      'failed',
      'skipped',
    ]);
  });

  it('keeps the preview DTO and reason types closed', () => {
    type Reason =
      'no_thread' | 'opted_out' | 'open_conversation' | 'recent_contact' | 'frequency_cap';
    expectTypeOf<shared.CampaignPreviewReason>().toEqualTypeOf<Reason>();
    expectTypeOf<shared.CampaignEligibilityPreviewDto>().toEqualTypeOf<{
      total: number;
      afterExclusions: number;
      exclusions: { reason: Reason; count: number }[];
      sample:
        { id: string; name: string | null; greetingName: string; phone: string | null }[] | null;
    }>();
  });

  it.each([undefined, 30, 60, 365])(
    'normalizes read-only reactivation preview at inactiveDays %s independently of rollout',
    (inactiveDays) => {
      const body = {
        ...reactivation,
        segmentId: null,
        trigger: { type: 'reactivation', ...(inactiveDays === undefined ? {} : { inactiveDays }) },
      };
      expect(contract('campaignEligibilityPreviewBodySchema').parse(body)).toEqual({
        ...body,
        trigger: { type: 'reactivation', inactiveDays: inactiveDays ?? 60 },
      });
      expect(contract('isCampaignKindAvailable')('reactivation', body.trigger)).toBe(
        shared.ENABLED_CONTINUOUS_TRIGGERS.includes('reactivation'),
      );
      expect(contract('isCampaignKindAvailable')('drip', entry.trigger)).toBe(
        shared.ENABLED_CONTINUOUS_TRIGGERS.includes('segment_entry'),
      );
    },
  );

  const preview = {
    total: 10,
    afterExclusions: 5,
    exclusions: [
      { reason: 'no_thread', count: 1 },
      { reason: 'opted_out', count: 1 },
      { reason: 'open_conversation', count: 1 },
      { reason: 'recent_contact', count: 1 },
      { reason: 'frequency_cap', count: 1 },
    ],
    sample: [{ id: ID, name: null, greetingName: 'Quý khách', phone: null }],
  };

  it('bounds nullable samples and requires disjoint non-negative exclusion counts', () => {
    const schema = contract('campaignEligibilityPreviewDtoSchema');
    for (const body of [
      preview,
      { ...preview, sample: null },
      {
        total: 20,
        afterExclusions: 20,
        exclusions: [],
        sample: Array.from({ length: 20 }, () => preview.sample[0]),
      },
    ]) {
      expect(schema.safeParse(body).success).toBe(true);
    }
    for (const body of [
      { ...preview, sample: Array.from({ length: 21 }, () => preview.sample[0]) },
      { ...preview, afterExclusions: 6 },
      { ...preview, total: -1 },
      { ...preview, afterExclusions: 5.5 },
      {
        ...preview,
        exclusions: [
          { reason: 'opted_out', count: 2 },
          { reason: 'opted_out', count: 3 },
        ],
      },
      { ...preview, exclusions: [{ reason: 'unknown', count: 5 }] },
      { ...preview, exclusions: [{ reason: 'opted_out', count: -1 }] },
      { ...preview, exclusions: [{ reason: 'opted_out', count: 0.5 }] },
      { total: 0, afterExclusions: 0, exclusions: [], sample: preview.sample },
      { ...preview, exclusions: [{ reason: 'outside_window', count: 5 }] },
      { ...preview, exclusions: [{ reason: 'unfriended_quota', count: 5 }] },
      { ...preview, exclusions: [{ reason: 'baseline', count: 5 }] },
    ]) {
      expect(schema.safeParse(body).success).toBe(false);
    }
  });

  it('accepts reconciled zeros and rejects internal details at every DTO boundary', () => {
    const schema = contract('campaignEligibilityPreviewDtoSchema');
    expect(
      schema.parse({
        total: 0,
        afterExclusions: 0,
        exclusions: [
          { reason: 'no_thread', count: 0 },
          { reason: 'opted_out', count: 0 },
          { reason: 'open_conversation', count: 0 },
          { reason: 'recent_contact', count: 0 },
          { reason: 'frequency_cap', count: 0 },
        ],
        sample: [],
      }),
    ).toMatchObject({ total: 0, afterExclusions: 0, sample: [] });
    for (const key of [
      'notEvaluated',
      'birthDate',
      'filter',
      'appointments',
      'completedAt',
      'conversationId',
      'threadId',
      'sourceKey',
      'source_key',
      'segmentBaselineAt',
      'enrollmentId',
      'zaloId',
    ]) {
      expect(schema.safeParse({ ...preview, [key]: null }).success, key).toBe(false);
      expect(
        schema.safeParse({ ...preview, sample: [{ ...preview.sample[0], [key]: null }] }).success,
        key,
      ).toBe(false);
      expect(
        schema.safeParse({
          ...preview,
          exclusions: preview.exclusions.map((item) => ({ ...item, [key]: null })),
        }).success,
        key,
      ).toBe(false);
    }
  });
});

describe('enrollment query and public DTO', () => {
  const reasons = [
    'opted_out',
    'replied',
    'booked',
    'left_segment',
    'merged',
    'appointment_reverted',
    'rebooked',
    'campaign_ended',
    'campaign_cancelled',
    'steps_changed',
    'package_changed',
  ];

  it('defaults to 30 and accepts only public statuses, steps and closed stop reasons', () => {
    const schema = contract('campaignEnrollmentQuerySchema');
    expect(schema.parse({})).toEqual({ limit: 30 });
    for (const status of ['active', 'completed', 'stopped']) {
      expect(schema.safeParse({ status }).success).toBe(true);
    }
    for (const reason of reasons) expect(schema.safeParse({ reason }).success).toBe(true);
    for (const currentStep of [1, 5, '1', '5']) {
      expect(schema.safeParse({ currentStep }).success).toBe(true);
    }
    expect(schema.parse({ currentStep: '2', limit: '50', cursor: 'x'.repeat(200) })).toEqual({
      currentStep: 2,
      limit: 50,
      cursor: 'x'.repeat(200),
    });
    expect(schema.safeParse({ limit: 1 }).success).toBe(true);
  });

  it.each([
    { status: 'excluded' },
    { status: 'unknown' },
    { reason: 'baseline' },
    { reason: 'free_text' },
    { currentStep: 0 },
    { currentStep: 6 },
    { currentStep: 1.5 },
    { currentStep: '1.5' },
    { limit: 0 },
    { limit: 51 },
    { limit: 1.5 },
    { cursor: 'x'.repeat(201) },
    { phones: ['0912345678'] },
    { zaloIds: [ID] },
    { customerIds: [ID] },
    { importId: ID },
    { filter: {} },
    { source_key: 'customer' },
    { birthDate: '1990-01-01' },
    { extra: true },
  ])('rejects excluded/internal/invalid query %j', (query) => {
    expect(contract('campaignEnrollmentQuerySchema').safeParse(query).success).toBe(false);
  });

  it('keeps excluded/baseline/source keys and birth dates out of enrollment responses', () => {
    const schema = contract('campaignEnrollmentDtoSchema');
    const dto = {
      id: ID,
      customerId: ID,
      shortId: '0000000a',
      name: null,
      phone: null,
      conversationId: null,
      triggerType: 'birthday',
      currentStep: 1,
      status: 'active',
      stopReason: null,
      createdAt: iso(ACTIVATION),
      endedAt: null,
    };
    expect(schema.safeParse(dto).success).toBe(true);
    expect(
      schema.safeParse({ ...dto, status: 'completed', endedAt: iso(ACTIVATION + DAY) }).success,
    ).toBe(true);
    for (const stopReason of reasons) {
      expect(
        schema.safeParse({ ...dto, status: 'stopped', stopReason, endedAt: iso(ACTIVATION + DAY) })
          .success,
      ).toBe(true);
    }
    for (const extra of [
      { status: 'excluded' },
      { stopReason: 'baseline' },
      { source_key: 'birthday:2030' },
      { sourceKey: 'birthday:2030' },
      { birth_date: '1990-01-01' },
      { birthDate: '1990-01-01' },
    ]) {
      expect(schema.safeParse({ ...dto, ...extra }).success).toBe(false);
    }
  });
});

// S15-08b (ADR 0003 M11): the continuous create body takes one account or an ordered set of 1-20.
describe('continuous create account set', () => {
  const B = '0190a000-0000-7000-8000-0000000000bb';
  const schema = () => contract('campaignContinuousCreateSchema');
  const noAccount = Object.fromEntries(
    Object.entries(create()).filter(([key]) => key !== 'channelAccountId'),
  );
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`);

  it('accepts the old single account and a set', () => {
    expect(schema().safeParse(create()).success).toBe(true);
    expect(schema().safeParse({ ...noAccount, channelAccountIds: [ID, B] }).success).toBe(true);
    expect(schema().safeParse({ ...noAccount, channelAccountIds: many(20) }).success).toBe(true);
  });
  it('rejects both, neither, empty, 21 ids and case-insensitive duplicates', () => {
    expect(schema().safeParse({ ...create(), channelAccountIds: [ID] }).success).toBe(false);
    expect(schema().safeParse(noAccount).success).toBe(false);
    expect(schema().safeParse({ ...noAccount, channelAccountIds: [] }).success).toBe(false);
    expect(schema().safeParse({ ...noAccount, channelAccountIds: many(21) }).success).toBe(false);
    expect(
      schema().safeParse({ ...noAccount, channelAccountIds: [B, B.toUpperCase()] }).success,
    ).toBe(false);
  });
  it('keeps the account set out of the patch body (immutable)', () => {
    expect(
      contract('campaignContinuousPatchSchema').safeParse({ version: 1, channelAccountIds: [ID] })
        .success,
    ).toBe(false);
  });
});

describe('package_expiring trigger (S31-06)', () => {
  const reminder = (patch: Record<string, unknown> = {}) => ({
    kind: 'event',
    trigger: { type: 'package_expiring', daysBefore: 7 },
    steps: [{ delayDays: 0, template: 'Chào {ten_khach}' }],
    endsAt: '2026-12-31T16:59:59.000Z',
    ...patch,
  });
  const parse = (value: unknown) => shared.campaignContinuousConfigSchema.safeParse(value).success;

  it.each([7, 1])('accepts an event campaign %i days before', (daysBefore) => {
    expect(parse(reminder({ trigger: { type: 'package_expiring', daysBefore } }))).toBe(true);
  });

  it.each([
    ['another mark', { trigger: { type: 'package_expiring', daysBefore: 3 } }],
    ['no mark', { trigger: { type: 'package_expiring' } }],
    ['an extra key', { trigger: { type: 'package_expiring', daysBefore: 7, delayMinutes: 60 } }],
    [
      'drip',
      {
        kind: 'drip',
        steps: [
          { delayDays: 0, template: 'Chào {ten_khach}' },
          { delayDays: 1, template: 'Chào {ten_khach}' },
        ],
      },
    ],
    ['a delayed step', { steps: [{ delayDays: 1, template: 'Chào {ten_khach}' }] }],
  ])('rejects %s', (_name, patch) => {
    expect(parse(reminder(patch))).toBe(false);
  });

  it('is an available producer', () => {
    expect(shared.isCampaignTriggerAvailable('package_expiring')).toBe(true);
  });
});
