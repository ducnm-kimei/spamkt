// S7-06a: shape/semantic contracts only. Producers, authorization and HTTP wiring come later.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { campaignAccountIdsSchema, oneAccountForm } from './campaign-api.ts';
import { ENROLLMENT_STOP_REASONS } from './campaign-enrollment.ts';
import { checkCampaignEndDate } from './campaign-schedule.ts';
import { validateCampaignTemplate } from './campaign-template.ts';
import { SEGMENT_PREVIEW_SAMPLE_MAX } from './segment-filter.ts';

const appointmentTrigger = z.strictObject({
  type: z.literal('appointment_completed'),
  serviceIds: z
    .array(z.uuid())
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length)
    .nullable(),
  delayMinutes: z.number().int().min(60).max(43200),
});
const birthdayTrigger = z.strictObject({ type: z.literal('birthday') });
const newCustomerTrigger = z.strictObject({
  type: z.literal('new_customer'),
  delayMinutes: z.number().int().min(60).max(10080),
});
const segmentEntryTrigger = z.strictObject({ type: z.literal('segment_entry') });
const reactivationTrigger = z.strictObject({
  type: z.literal('reactivation'),
  inactiveDays: z.number().int().min(30).max(365).default(60),
});
const packageExpiringTrigger = z.strictObject({
  type: z.literal('package_expiring'),
  daysBefore: z.union([z.literal(7), z.literal(1)]),
});
export const campaignTriggerSchema = z.discriminatedUnion('type', [
  appointmentTrigger,
  birthdayTrigger,
  newCustomerTrigger,
  segmentEntryTrigger,
  reactivationTrigger,
  packageExpiringTrigger,
]);
export type CampaignTrigger = z.infer<typeof campaignTriggerSchema>;
export type CampaignTriggerType = CampaignTrigger['type'];
export type CampaignContinuousKind = 'event' | 'drip' | 'reactivation';

const triggersByKind: Readonly<Record<CampaignContinuousKind, readonly CampaignTriggerType[]>> =
  Object.freeze({
    event: Object.freeze([
      'appointment_completed',
      'birthday',
      'new_customer',
      'package_expiring',
    ] as const),
    drip: Object.freeze([
      'appointment_completed',
      'birthday',
      'new_customer',
      'segment_entry',
    ] as const),
    reactivation: Object.freeze(['reactivation'] as const),
  });
const continuousKind = z.enum(['event', 'drip', 'reactivation']);

// S7-08d/S7-09c: every trigger whose producer is merged is enabled.
export const ENABLED_CONTINUOUS_TRIGGERS: readonly CampaignTriggerType[] = Object.freeze([
  'appointment_completed',
  'new_customer',
  'birthday',
  'segment_entry',
  'reactivation',
  'package_expiring',
]);
export function isCampaignTriggerAvailable(type: string): boolean {
  return ENABLED_CONTINUOUS_TRIGGERS.some((enabled) => enabled === type);
}
export function isCampaignKindAvailable(kind: string, trigger?: unknown): boolean {
  if (kind === 'broadcast') return true;
  const parsedKind = continuousKind.safeParse(kind);
  if (!parsedKind.success) return false;
  const supported = triggersByKind[parsedKind.data];
  if (trigger === undefined) return supported.some(isCampaignTriggerAvailable);
  const parsed = campaignTriggerSchema.safeParse(trigger);
  return (
    parsed.success &&
    supported.includes(parsed.data.type) &&
    isCampaignTriggerAvailable(parsed.data.type)
  );
}

export const campaignStepSchema = z.strictObject({
  delayDays: z.number().int().min(0).max(60),
  // Existing validator counts code points, enforces the DB's 1000 chars and worst-case render size.
  template: z.string().refine((text) => validateCampaignTemplate(text).ok, 'TEMPLATE_INVALID'),
});
export type CampaignStep = z.infer<typeof campaignStepSchema>;
const CAMPAIGN_STEPS_MAX_JSON_BYTES = 16384;
function campaignStepsJsonByteUpperBound(steps: readonly CampaignStep[]): number {
  const delimiters = 2 + Math.max(steps.length - 1, 0) * 2;
  return steps.reduce((total, step) => {
    let templateBytes = 2;
    for (const character of step.template) {
      const codePoint = character.codePointAt(0)!;
      templateBytes +=
        codePoint <= 0x1f
          ? 6
          : codePoint === 0x22 || codePoint === 0x5c
            ? 2
            : codePoint <= 0x7f
              ? 1
              : codePoint <= 0x7ff
                ? 2
                : codePoint <= 0xffff
                  ? 3
                  : 4;
    }
    // Covers jsonb::text key names, numeric delay, quotes, braces, colons, commas and spaces.
    return total + templateBytes + 40;
  }, delimiters);
}
const steps = z
  .array(campaignStepSchema)
  .min(1)
  .max(5)
  .refine(
    (value) => campaignStepsJsonByteUpperBound(value) <= CAMPAIGN_STEPS_MAX_JSON_BYTES,
    'STEPS_INVALID',
  );
const endDate = z.iso.datetime({ offset: true });
const segmentId = z.uuid().nullable().optional();
const name = z
  .string()
  .refine((text) => !text.includes('\u0000') && isWellFormedText(text), 'NUL or lone surrogate')
  .transform((text) => text.trim())
  .refine((text) => [...text].length >= 1 && [...text].length <= 120, 'not 1-120 chars');
const configShape = {
  kind: continuousKind,
  segmentId,
  trigger: campaignTriggerSchema,
  steps,
  endsAt: endDate,
};
type ConfigInput = z.infer<z.ZodObject<typeof configShape>>;
function refineConfig(config: ConfigInput, ctx: z.RefinementCtx): void {
  if (
    !triggersByKind[config.kind].includes(config.trigger.type) ||
    (config.trigger.type === 'segment_entry' && !config.segmentId)
  ) {
    ctx.addIssue({ code: 'custom', path: ['trigger'], message: 'TRIGGER_INVALID' });
  }
  if (
    config.kind === 'drip'
      ? config.steps.length < 2
      : config.steps.length !== 1 || config.steps[0]?.delayDays !== 0
  ) {
    ctx.addIssue({ code: 'custom', path: ['steps'], message: 'STEPS_INVALID' });
  }
}
export const campaignContinuousConfigSchema = z.strictObject(configShape).superRefine(refineConfig);
export type CampaignContinuousConfig = z.infer<typeof campaignContinuousConfigSchema>;
// S15-08b: one account (old body) or an ordered set of 1-20; the patch body never changes the set.
export const campaignContinuousCreateSchema = z
  .strictObject({
    name,
    branchId: z.uuid(),
    channelAccountId: z.uuid().optional(),
    channelAccountIds: campaignAccountIdsSchema.optional(),
    ...configShape,
  })
  .superRefine(refineConfig)
  .refine(oneAccountForm, { message: 'channelAccountId xor channelAccountIds' });
export type CampaignContinuousCreateBody = z.infer<typeof campaignContinuousCreateSchema>;
export const campaignContinuousPatchSchema = z.strictObject({
  version: z.number().int().min(1).max(2147483647),
  name: name.optional(),
  segmentId,
  trigger: campaignTriggerSchema.optional(),
  steps: steps.optional(),
  endsAt: endDate.optional(),
});
export type CampaignContinuousPatchBody = z.infer<typeof campaignContinuousPatchSchema>;

export type CampaignContinuousErrorCode =
  | 'BAD_REQUEST'
  | 'TRIGGER_INVALID'
  | 'STEPS_INVALID'
  | 'TEMPLATE_INVALID'
  | 'END_DATE_REQUIRED'
  | 'END_DATE_INVALID';
export type CampaignContinuousValidationResult =
  { ok: true; config: CampaignContinuousConfig } | { ok: false; code: CampaignContinuousErrorCode };
export interface CampaignContinuousClock {
  activationAt: number;
  startsAt: number;
}

// Unknown keys win over semantic errors. Discriminated triggers report only their selected arm.
function configError(error: z.ZodError, endsAt: unknown): CampaignContinuousErrorCode {
  const issues = error.issues;
  if (issues.some((issue) => issue.code === 'unrecognized_keys' || issue.path.length === 0)) {
    return 'BAD_REQUEST';
  }
  if (issues.some(({ path }) => ['kind', 'trigger', 'segmentId'].includes(String(path[0])))) {
    return 'TRIGGER_INVALID';
  }
  const stepIssues = issues.filter(({ path }) => path[0] === 'steps');
  if (stepIssues.some(({ path, code }) => path[2] !== 'template' || code !== 'custom')) {
    return 'STEPS_INVALID';
  }
  if (stepIssues.length) return 'TEMPLATE_INVALID';
  return endsAt === undefined || endsAt === null ? 'END_DATE_REQUIRED' : 'END_DATE_INVALID';
}
/** Supply the server's activation/start instants; this validator never reads the clock. */
export function validateCampaignContinuousConfig(
  input: unknown,
  clock: CampaignContinuousClock,
): CampaignContinuousValidationResult {
  const parsed = campaignContinuousConfigSchema.safeParse(input);
  if (!parsed.success) {
    const end =
      input !== null && typeof input === 'object' && 'endsAt' in input ? input.endsAt : undefined;
    return { ok: false, code: configError(parsed.error, end) };
  }
  const end = checkCampaignEndDate({ ...clock, endsAt: Date.parse(parsed.data.endsAt) });
  return end.ok ? { ok: true, config: parsed.data } : end;
}

// S15-08c (ADR 0003 M11): the branch plus exactly one of the single account or the account set.
const previewScope = {
  branchId: z.uuid(),
  channelAccountId: z.uuid().optional(),
  channelAccountIds: campaignAccountIdsSchema.optional(),
};
export const campaignEligibilityPreviewBodySchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      ...previewScope,
      kind: z.literal('reactivation'),
      trigger: reactivationTrigger,
      segmentId,
    }),
    z.strictObject({
      ...previewScope,
      kind: z.literal('drip'),
      trigger: segmentEntryTrigger,
      segmentId: z.uuid(),
    }),
  ])
  .refine(oneAccountForm, { message: 'channelAccountId xor channelAccountIds' });
export type CampaignEligibilityPreviewBody = z.infer<typeof campaignEligibilityPreviewBodySchema>;
const previewEnvelopeSchema = z.strictObject({
  ...previewScope,
  kind: z.unknown(),
  trigger: campaignTriggerSchema,
  segmentId,
});
/** Reuse builder semantics, including unknown-key precedence, without its write rollout gate. */
export function validateCampaignEligibilityPreview(
  input: unknown,
):
  | { ok: true; body: CampaignEligibilityPreviewBody }
  | { ok: false; code: 'BAD_REQUEST' | 'TRIGGER_INVALID' } {
  const envelope = previewEnvelopeSchema.safeParse(input);
  if (!envelope.success) {
    const code = configError(envelope.error, undefined);
    return { ok: false, code: code === 'TRIGGER_INVALID' ? code : 'BAD_REQUEST' };
  }
  if (!oneAccountForm(envelope.data)) return { ok: false, code: 'BAD_REQUEST' };
  // The envelope already rejected unknown keys and malformed identities. Remaining failures are
  // unsupported preview modes or a missing segment, including valid fields of another trigger arm.
  const parsed = campaignEligibilityPreviewBodySchema.safeParse(envelope.data);
  return parsed.success ? { ok: true, body: parsed.data } : { ok: false, code: 'TRIGGER_INVALID' };
}
export const CAMPAIGN_PREVIEW_REASONS = [
  'no_thread',
  'opted_out',
  'open_conversation',
  'recent_contact',
  'frequency_cap',
] as const;
export type CampaignPreviewReason = (typeof CAMPAIGN_PREVIEW_REASONS)[number];
const count = z.number().int().min(0);
export const campaignEligibilityPreviewDtoSchema = z
  .strictObject({
    total: count,
    afterExclusions: count,
    exclusions: z
      .array(z.strictObject({ reason: z.enum(CAMPAIGN_PREVIEW_REASONS), count }))
      .max(CAMPAIGN_PREVIEW_REASONS.length),
    sample: z
      .array(
        z.strictObject({
          id: z.uuid(),
          name: z.string().nullable(),
          greetingName: z.string(),
          phone: z.string().nullable(),
        }),
      )
      .max(SEGMENT_PREVIEW_SAMPLE_MAX)
      .nullable(),
  })
  .refine(
    (value) =>
      new Set(value.exclusions.map(({ reason }) => reason)).size === value.exclusions.length &&
      value.afterExclusions + value.exclusions.reduce((sum, item) => sum + item.count, 0) ===
        value.total &&
      (value.sample === null || value.sample.length <= value.afterExclusions),
  );
export type CampaignEligibilityPreviewDto = z.infer<typeof campaignEligibilityPreviewDtoSchema>;

export const CAMPAIGN_ENROLLMENT_STATUSES = ['active', 'completed', 'stopped'] as const;
export type CampaignEnrollmentStatus = (typeof CAMPAIGN_ENROLLMENT_STATUSES)[number];
export const campaignEnrollmentQuerySchema = z.strictObject({
  currentStep: z.coerce.number().int().min(1).max(5).optional(),
  status: z.enum(CAMPAIGN_ENROLLMENT_STATUSES).optional(),
  reason: z.enum(ENROLLMENT_STOP_REASONS).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  cursor: z.string().max(200).optional(),
});
export type CampaignEnrollmentQuery = z.infer<typeof campaignEnrollmentQuerySchema>;
/** Customer/chat scope and phone masking are applied by the later enrollment service. */
export const campaignEnrollmentDtoSchema = z
  .strictObject({
    id: z.uuid(),
    customerId: z.uuid(),
    shortId: z.string(),
    name: z.string().nullable(),
    phone: z.string().nullable(),
    conversationId: z.uuid().nullable(),
    triggerType: z.enum([
      'appointment_completed',
      'birthday',
      'new_customer',
      'segment_entry',
      'reactivation',
      'package_expiring',
    ]),
    currentStep: z.number().int().min(1).max(5),
    status: z.enum(CAMPAIGN_ENROLLMENT_STATUSES),
    stopReason: z.enum(ENROLLMENT_STOP_REASONS).nullable(),
    createdAt: endDate,
    endedAt: endDate.nullable(),
  })
  .refine(
    ({ status, stopReason, endedAt }) =>
      (status === 'active') === (endedAt === null) &&
      (status === 'stopped') === (stopReason !== null),
  );
export type CampaignEnrollmentDto = z.infer<typeof campaignEnrollmentDtoSchema>;
