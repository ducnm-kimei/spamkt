// S5-05a: branch shift-template contracts (migration 0061). Local times never cross midnight.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { localDayUtcRange } from './booking-time.ts';

export const SHIFT_ERROR_CODES = {
  SHIFT_OVERLAP: 'SHIFT_OVERLAP',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  TEMPLATE_NAME_TAKEN: 'TEMPLATE_NAME_TAKEN',
  TEMPLATE_ARCHIVED: 'TEMPLATE_ARCHIVED',
  PERFORMER_NOT_ELIGIBLE: 'PERFORMER_NOT_ELIGIBLE',
  PERFORMER_OFF_SHIFT: 'PERFORMER_OFF_SHIFT',
} as const;
export const SHIFT_TEMPLATE_STATUSES = ['active', 'archived'] as const;

const trimmed = (min: number, max: number) =>
  z
    .string()
    .refine((s) => !s.includes('\u0000') && isWellFormedText(s), 'NUL or lone surrogate')
    .transform((s) => s.trim())
    .refine((s) => [...s].length >= min && [...s].length <= max, `not ${min}-${max} chars`);
const name = trimmed(1, 60);
const hm = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5][05]$/, 'HH:MM in five-minute steps');
export const shiftTemplateSegmentSchema = z
  .strictObject({ startsLocal: hm, endsLocal: hm })
  .refine((s) => s.startsLocal < s.endsLocal, 'startsLocal before endsLocal');
export type ShiftTemplateSegment = z.infer<typeof shiftTemplateSegmentSchema>;
export const shiftTemplateSegmentsSchema = z
  .array(shiftTemplateSegmentSchema)
  .min(1)
  .max(6)
  .refine(
    (segments) => segments.every((s, i) => i === 0 || segments[i - 1]!.endsLocal <= s.startsLocal),
    'segments must be ordered and non-overlapping',
  );
export const shiftTemplateCreateSchema = z.strictObject({
  name,
  segments: shiftTemplateSegmentsSchema,
});
export const shiftTemplatePutSchema = z.strictObject({
  version: z.int32().min(1),
  name,
  status: z.enum(SHIFT_TEMPLATE_STATUSES),
  segments: shiftTemplateSegmentsSchema,
});
export type ShiftTemplateCreateBody = z.infer<typeof shiftTemplateCreateSchema>;
export type ShiftTemplatePutBody = z.infer<typeof shiftTemplatePutSchema>;

export const shiftDateSchema = z.iso.date().refine((date) => {
  try {
    localDayUtcRange(date);
    return true;
  } catch {
    return false;
  }
}, 'supported calendar date');
export const shiftPutSchema = z.strictObject({
  version: z.int32().min(0),
  templateIds: z
    .array(z.uuid())
    .max(6)
    .refine(
      (templateIds) =>
        new Set(templateIds.map((templateId) => templateId.toLowerCase())).size ===
        templateIds.length,
      'template ids must be unique',
    ),
});
const uniqueTemplateIds = z
  .array(z.uuid())
  .max(6)
  .refine(
    (templateIds) =>
      new Set(templateIds.map((templateId) => templateId.toLowerCase())).size ===
      templateIds.length,
    'template ids must be unique',
  );
export const shiftBulkPutSchema = z
  .strictObject({
    userIds: z.array(z.uuid()).min(1).max(200).optional(),
    dates: z.array(shiftDateSchema).min(1).max(7),
    templateIds: uniqueTemplateIds,
  })
  .refine(
    ({ userIds }) =>
      userIds === undefined ||
      new Set(userIds.map((id) => id.toLowerCase())).size === userIds.length,
    'user ids must be unique',
  )
  .refine(({ dates }) => new Set(dates).size === dates.length, 'dates must be unique')
  .transform((body) => ({
    ...body,
    ...(body.userIds === undefined ? {} : { userIds: body.userIds.map((id) => id.toLowerCase()) }),
  }));
export type ShiftBulkPut = z.infer<typeof shiftBulkPutSchema>;
export type ShiftBulkResult = {
  appliedCells: number;
  created: number;
  removed: number;
  affectedAppointmentIds: string[];
};
export const shiftCopyWeekSchema = z.strictObject({
  sourceWeekStart: shiftDateSchema,
  repeatWeeks: z.int().min(1).max(12),
  userId: z.uuid().optional(),
});
export const shiftListQuerySchema = z
  .strictObject({ from: shiftDateSchema, to: shiftDateSchema })
  .refine(
    ({ from, to }) => to >= from && Date.parse(to) - Date.parse(from) < 62 * 86_400_000,
    'ordered range of at most 62 calendar days',
  );
export const shiftOverlapDetailsSchema = z.strictObject({
  dates: z.array(shiftDateSchema).min(1).max(84),
});
export type ShiftDayResult = { version: number; affectedAppointmentIds: string[] };
export type ShiftCopyResult = {
  created: number;
  skipped: { userId: string; workDate: string; reason: 'already_has_shift' }[];
  affectedAppointmentIds: string[];
};

export const SUGGESTED_SHIFT_TEMPLATES = [
  { name: 'Sáng', segments: [{ startsLocal: '08:00', endsLocal: '12:00' }] },
  { name: 'Chiều', segments: [{ startsLocal: '13:00', endsLocal: '17:00' }] },
  { name: 'Tối', segments: [{ startsLocal: '17:00', endsLocal: '20:00' }] },
  {
    name: 'Full',
    segments: [
      { startsLocal: '08:00', endsLocal: '12:00' },
      { startsLocal: '13:00', endsLocal: '17:00' },
    ],
  },
] as const;
