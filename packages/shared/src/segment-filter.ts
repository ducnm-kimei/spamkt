// S6-05a; US-CMP segments: versioned segment filter schema. Pure; no free text, phone or
// skin/health fields (invariant 7).
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { campaignAudienceOptionsSchema } from './campaign-rules.ts';
import {
  CUSTOMER_GENDERS,
  type CUSTOMER_SOURCES,
  CUSTOMER_STAGES,
  CUSTOMER_TIERS,
} from './customers.ts';

export const SEGMENT_FILTER_VERSION = 2;
export const SEGMENT_FILTER_VERSIONS = [1, 2] as const;
const MAX_JSON = 32768;

const uuids = z.array(z.uuid()).min(1).max(20);
function enumList<const T extends readonly [string, ...string[]]>(values: T) {
  return z
    .array(z.enum(values))
    .min(1)
    .max(values.length)
    .refine((a) => new Set(a).size === a.length, 'duplicate values');
}
const day = z.string().refine((s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}, 'invalid date');

const sale = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('has_sale') }),
  z.strictObject({ kind: z.literal('no_sale') }),
  z.strictObject({ kind: z.literal('sale'), userIds: uuids }),
]);
const appointment = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('never') }),
  z
    .strictObject({ kind: z.literal('completed_between'), from: day, to: day })
    .refine((v) => v.to >= v.from, 'to before from'),
]);

// CRM imports must not expand campaign targeting (invariant 6; ERD decision 53).
export const SEGMENT_SOURCES = [
  'zalo',
  'manual',
  'booking',
  // S15-15e: friend-list customers, only when chosen explicitly (default segments skip them).
  'zalo_sync',
] as const satisfies readonly (typeof CUSTOMER_SOURCES)[number][];

const v1Shape = {
  tagIdsAny: uuids.optional(),
  tagIdsNone: uuids.optional(),
  tiers: enumList(CUSTOMER_TIERS).optional(),
  stages: enumList(CUSTOMER_STAGES).optional(),
  genders: enumList(CUSTOMER_GENDERS).optional(),
  sources: enumList(SEGMENT_SOURCES).optional(),
  birthMonths: z
    .array(z.number().int().min(1).max(12))
    .min(1)
    .max(12)
    .refine((a) => new Set(a).size === a.length, 'duplicate values')
    .optional(),
  createdFrom: day.optional(),
  createdTo: day.optional(),
  sale: sale.optional(),
  appointment: appointment.optional(),
};

const createdRange = (v: { createdFrom?: string | undefined; createdTo?: string | undefined }) =>
  v.createdFrom === undefined || v.createdTo === undefined || v.createdTo >= v.createdFrom;

export const segmentFilterV1Schema = z.strictObject(v1Shape).refine(createdRange, {
  message: 'createdTo before createdFrom',
});

export type SegmentFilterV1 = z.infer<typeof segmentFilterV1Schema>;

// S18-06a (Q-86 (a)): v2 customer id lists. Lowercase first so case variants count as duplicates.
const customerIds = z
  .array(z.uuid().transform((s) => s.toLowerCase()))
  .min(1)
  .max(200)
  .refine((a) => new Set(a).size === a.length, 'duplicate values');

/** The v1 condition fields (everything except the v2 include/exclude lists and the flag). */
export const SEGMENT_CONDITION_FIELDS = [
  'tagIdsAny',
  'tagIdsNone',
  'tiers',
  'stages',
  'genders',
  'sources',
  'birthMonths',
  'createdFrom',
  'createdTo',
  'sale',
  'appointment',
] as const satisfies readonly (keyof SegmentFilterV1)[];

export const hasSegmentConditions = (f: object): boolean =>
  SEGMENT_CONDITION_FIELDS.some((k) => (f as Record<string, unknown>)[k] !== undefined);

export const segmentFilterV2Schema = z
  .strictObject({
    ...v1Shape,
    includeCustomerIds: customerIds.optional(),
    excludeCustomerIds: customerIds.optional(),
    onlyIncluded: z.literal(true).optional(),
    /** The customers an uploaded list matched or created; grows while its lookups run. Set by the
     * server when the list is confirmed, never by a client. */
    importId: z.uuid().optional(),
  })
  .refine(createdRange, { message: 'createdTo before createdFrom' })
  .refine(
    (v) =>
      !v.includeCustomerIds ||
      !v.excludeCustomerIds ||
      !v.includeCustomerIds.some((id) => v.excludeCustomerIds?.includes(id)),
    { message: 'include and exclude share an id' },
  )
  .refine((v) => v.onlyIncluded !== true || !hasSegmentConditions(v), {
    message: 'onlyIncluded excludes conditions',
  })
  .refine(
    (v) =>
      v.importId === undefined ||
      (!hasSegmentConditions(v) && !v.includeCustomerIds && !v.onlyIncluded),
    { message: 'importId excludes conditions and listed customers' },
  )
  // D4: ids with no conditions and no flag would mean "the whole tenant plus these ids".
  .refine(
    (v) => v.includeCustomerIds === undefined || hasSegmentConditions(v) || v.onlyIncluded === true,
    { message: 'includeCustomerIds needs conditions or onlyIncluded' },
  );

export type SegmentFilterV2 = z.infer<typeof segmentFilterV2Schema>;
export type SegmentFilter = SegmentFilterV2;

export const SEGMENT_FILTER_FIELDS = [
  ...SEGMENT_CONDITION_FIELDS,
  'includeCustomerIds',
  'excludeCustomerIds',
  'onlyIncluded',
  'importId',
] as const satisfies readonly (keyof SegmentFilter)[];

export type ParsedSegmentFilter =
  | { ok: true; filter: SegmentFilter }
  | { ok: false; code: 'UNSUPPORTED_VERSION' | 'INVALID_FILTER' };

export function parseSegmentFilter(version: number, raw: unknown): ParsedSegmentFilter {
  if (!(SEGMENT_FILTER_VERSIONS as readonly number[]).includes(version)) {
    return { ok: false, code: 'UNSUPPORTED_VERSION' };
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(raw);
  } catch {
    json = undefined;
  }
  if (json === undefined || json.length > MAX_JSON) return { ok: false, code: 'INVALID_FILTER' };
  const parsed =
    version === 1 ? segmentFilterV1Schema.safeParse(raw) : segmentFilterV2Schema.safeParse(raw);
  return parsed.success ? { ok: true, filter: parsed.data } : { ok: false, code: 'INVALID_FILTER' };
}

/** Every customer id a filter lists: include first, then exclude (empty for v1). */
export const segmentFilterCustomerIds = (f: SegmentFilter): string[] => [
  ...(f.includeCustomerIds ?? []),
  ...(f.excludeCustomerIds ?? []),
];

/** Field codes whose values differ, in SEGMENT_FILTER_FIELDS order; never the values. */
export function changedFilterFields(a: SegmentFilter, b: SegmentFilter): string[] {
  return SEGMENT_FILTER_FIELDS.filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f]));
}

export const SEGMENT_ERROR_CODES = {
  SEGMENT_IN_USE: 'SEGMENT_IN_USE',
  SEGMENT_NAME_TAKEN: 'SEGMENT_NAME_TAKEN',
  CAMPAIGN_DISABLED: 'CAMPAIGN_DISABLED',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const;
export const SEGMENT_API_STATUSES = ['active', 'archived'] as const;

export const segmentName = z
  .string()
  .refine((s) => !s.includes('\u0000') && isWellFormedText(s), 'NUL or lone surrogate')
  .transform((s) => s.trim())
  .refine((s) => [...s].length >= 1 && [...s].length <= 120, 'not 1-120 chars');
const filterBody = z.record(z.string(), z.unknown());

export const segmentCreateSchema = z.strictObject({
  name: segmentName,
  branchId: z.uuid().nullable(),
  filterVersion: z.literal(SEGMENT_FILTER_VERSIONS),
  filter: filterBody,
});
export type SegmentCreateBody = z.infer<typeof segmentCreateSchema>;

export const segmentPatchSchema = z
  .strictObject({
    version: z.number().int().min(1).max(2147483647),
    name: segmentName.optional(),
    filterVersion: z.literal(SEGMENT_FILTER_VERSIONS).optional(),
    filter: filterBody.optional(),
    status: z.enum(SEGMENT_API_STATUSES).optional(),
  })
  .refine((v) => (v.filter === undefined) === (v.filterVersion === undefined), {
    message: 'filter and filterVersion go together',
  });
export type SegmentPatchBody = z.infer<typeof segmentPatchSchema>;

export const segmentListQuerySchema = z.strictObject({
  status: z.enum(SEGMENT_API_STATUSES).default('active'),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  cursor: z.string().max(200).optional(),
});
export type SegmentListQuery = z.infer<typeof segmentListQuerySchema>;

export interface SegmentDto {
  id: string;
  branchId: string | null;
  name: string;
  filterVersion: number;
  filter: Record<string, unknown>;
  status: 'active' | 'archived';
  version: number;
  createdAt: string;
  updatedAt: string;
}

// S6-07b: preview body. Exactly one of segmentId or (filterVersion + filter).
export const SEGMENT_PREVIEW_SAMPLE_MAX = 20;
export const segmentPreviewBodySchema = z
  .strictObject({
    channelAccountId: z.uuid(),
    segmentId: z.uuid().optional(),
    filterVersion: z.literal(SEGMENT_FILTER_VERSIONS).optional(),
    filter: filterBody.optional(),
    audienceOptions: campaignAudienceOptionsSchema.optional(),
  })
  .refine(
    (v) =>
      v.segmentId === undefined
        ? v.filter !== undefined && v.filterVersion !== undefined
        : v.filter === undefined && v.filterVersion === undefined,
    { message: 'give segmentId, or filter with filterVersion' },
  );
export type SegmentPreviewBody = z.infer<typeof segmentPreviewBodySchema>;

export const SEGMENT_PREVIEW_REASONS = [
  'no_thread',
  'opted_out',
  'open_conversation',
  'recent_contact',
] as const;
export interface SegmentPreviewDto {
  total: number;
  includedAdded: number;
  excludedRemoved: number;
  remaining: number;
  afterExclusions: number;
  exclusions: { reason: (typeof SEGMENT_PREVIEW_REASONS)[number]; count: number }[];
  notEvaluated: 'frequency_cap'[];
  sample: { id: string; name: string | null; greetingName: string; phone: string | null }[] | null;
}
