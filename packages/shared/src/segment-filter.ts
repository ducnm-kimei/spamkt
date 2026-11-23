// S6-05a; US-CMP segments: versioned segment filter schema. Pure; no free text, phone or
// skin/health fields (invariant 7).
import { z } from 'zod';
import {
  CUSTOMER_GENDERS,
  CUSTOMER_SOURCES,
  CUSTOMER_STAGES,
  CUSTOMER_TIERS,
} from './customers.ts';

export const SEGMENT_FILTER_VERSION = 1;
const MAX_JSON = 8192;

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

export const segmentFilterV1Schema = z
  .strictObject({
    tagIdsAny: uuids.optional(),
    tagIdsNone: uuids.optional(),
    tiers: enumList(CUSTOMER_TIERS).optional(),
    stages: enumList(CUSTOMER_STAGES).optional(),
    genders: enumList(CUSTOMER_GENDERS).optional(),
    sources: enumList(CUSTOMER_SOURCES).optional(),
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
  })
  .refine(
    (v) => v.createdFrom === undefined || v.createdTo === undefined || v.createdTo >= v.createdFrom,
    {
      message: 'createdTo before createdFrom',
    },
  );

export type SegmentFilterV1 = z.infer<typeof segmentFilterV1Schema>;

export const SEGMENT_FILTER_FIELDS = [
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

export type ParsedSegmentFilter =
  | { ok: true; filter: SegmentFilterV1 }
  | { ok: false; code: 'UNSUPPORTED_VERSION' | 'INVALID_FILTER' };

export function parseSegmentFilter(version: number, raw: unknown): ParsedSegmentFilter {
  if (version !== SEGMENT_FILTER_VERSION) return { ok: false, code: 'UNSUPPORTED_VERSION' };
  let json: string | undefined;
  try {
    json = JSON.stringify(raw);
  } catch {
    json = undefined;
  }
  if (json === undefined || json.length > MAX_JSON) return { ok: false, code: 'INVALID_FILTER' };
  const parsed = segmentFilterV1Schema.safeParse(raw);
  return parsed.success ? { ok: true, filter: parsed.data } : { ok: false, code: 'INVALID_FILTER' };
}

/** Field codes whose values differ, in SEGMENT_FILTER_FIELDS order; never the values. */
export function changedFilterFields(a: SegmentFilterV1, b: SegmentFilterV1): string[] {
  return SEGMENT_FILTER_FIELDS.filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f]));
}
