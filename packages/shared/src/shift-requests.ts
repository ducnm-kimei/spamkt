import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { localDayUtcRange } from './booking-time.ts';
import { shiftDateSchema } from './shift-config.ts';

export const SHIFT_REQUEST_ERROR_CODES = {
  TIME_OFF_OVERLAP: 'TIME_OFF_OVERLAP',
  TIME_OFF_IN_PAST: 'TIME_OFF_IN_PAST',
  SWAP_DATE_IN_PAST: 'SWAP_DATE_IN_PAST',
  SWAP_ALREADY_PENDING: 'SWAP_ALREADY_PENDING',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const;
export const SHIFT_SWAP_ERROR_CODES = {
  SWAP_SOURCE_EMPTY: 'SWAP_SOURCE_EMPTY',
} as const;

const reasonSchema = z
  .string()
  .refine((value) => !value.includes('\u0000') && isWellFormedText(value), 'NUL or lone surrogate')
  .transform((value) => value.trim() || undefined)
  .refine(
    (value) => value === undefined || ([...value].length >= 1 && [...value].length <= 500),
    'reason must be 1-500 chars',
  );

const common = { userId: z.uuid().optional(), reason: reasonSchema.optional() };
export const timeOffCreateSchema = z.union([
  z
    .strictObject({
      allDay: z.literal(false),
      startsAt: z.iso.datetime({ offset: true }),
      endsAt: z.iso.datetime({ offset: true }),
      ...common,
    })
    .refine((body) => Date.parse(body.startsAt) < Date.parse(body.endsAt), 'startsAt before endsAt')
    .refine(
      (body) => Date.parse(body.endsAt) - Date.parse(body.startsAt) <= 62 * 86_400_000,
      'range at most 62 days',
    ),
  z
    .strictObject({
      allDay: z.literal(true),
      fromDate: shiftDateSchema,
      toDate: shiftDateSchema,
      ...common,
    })
    .refine((body) => body.toDate >= body.fromDate, 'ordered range')
    .refine(
      (body) => Date.parse(body.toDate) - Date.parse(body.fromDate) < 62 * 86_400_000,
      'range at most 62 days',
    ),
]);
export type TimeOffCreateBody = z.infer<typeof timeOffCreateSchema>;

export const timeOffListQuerySchema = z
  .strictObject({
    from: shiftDateSchema,
    to: shiftDateSchema,
    status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  })
  .refine(
    ({ from, to }) => to >= from && Date.parse(to) - Date.parse(from) < 62 * 86_400_000,
    'ordered range of at most 62 days',
  );
export const timeOffCancelSchema = z.strictObject({ version: z.int32().min(1) });
export const timeOffApproveSchema = timeOffCancelSchema;
export const timeOffRejectSchema = z.strictObject({
  version: z.int32().min(1),
  reason: z
    .string()
    .refine(
      (value) => !value.includes('\u0000') && isWellFormedText(value),
      'NUL or lone surrogate',
    )
    .transform((value) => value.trim())
    .refine(
      (value) => [...value].length >= 1 && [...value].length <= 200,
      'reason must be 1-200 chars',
    ),
});

export const shiftSwapCreateSchema = z.strictObject({
  sourceWorkDate: shiftDateSchema,
  targetWorkDate: shiftDateSchema,
  targetTemplateId: z.uuid(),
  reason: reasonSchema.optional(),
});
export type ShiftSwapCreateBody = z.infer<typeof shiftSwapCreateSchema>;
export const shiftSwapListQuerySchema = timeOffListQuerySchema;
export const shiftSwapCancelSchema = timeOffCancelSchema;
export const shiftSwapApproveSchema = timeOffApproveSchema;
export const shiftSwapRejectSchema = timeOffRejectSchema;

export function timeOffRangeMs(body: TimeOffCreateBody): [number, number] {
  let range: [number, number];
  if (body.allDay) {
    const [start] = localDayUtcRange(body.fromDate);
    const [, end] = localDayUtcRange(body.toDate);
    range = [start, end];
  } else {
    range = [Date.parse(body.startsAt), Date.parse(body.endsAt)];
  }
  if (range[1] <= range[0] || range[1] - range[0] > 62 * 86_400_000)
    throw new RangeError('time-off range exceeds 62 days');
  return range;
}

export type TimeOffDto = {
  id: string;
  branchId: string;
  userId: string;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  requestedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  version: number;
};

export type TimeOffDecisionResult = {
  request: TimeOffDto;
  /** At most 200 IDs; affectedCount includes every affected appointment. */
  affectedAppointmentIds: string[];
  affectedCount: number;
};

export type ShiftSwapDto = {
  id: string;
  branchId: string;
  userId: string;
  sourceWorkDate: string;
  targetWorkDate: string;
  targetTemplateId: string;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  version: number;
};

export type ShiftSwapDecisionResult = {
  request: ShiftSwapDto;
  affectedAppointmentIds: string[];
};
