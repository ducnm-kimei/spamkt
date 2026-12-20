import { SHIFT_ERROR_CODES, type ShiftBulkPut } from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { APPOINTMENTS_KEY } from '@/lib/appointments/queries';
import { SHIFTS_KEY, TIME_OFF_KEY } from './queries';

export type ShiftDayResult = components['schemas']['ShiftDayResultDto'];
export type ShiftCopyResult = components['schemas']['ShiftCopyResultDto'];
export type ShiftBulkResult = components['schemas']['ShiftBulkResultDto'];
export type CopyWeekBody = components['schemas']['CopyShiftWeekBodyDto'];
export type SetShiftDayVars = {
  userId: string;
  workDate: string;
  version: number;
  templateIds: string[];
};

export type ShiftWriteErrorKey =
  'conflict' | 'overlap' | 'notEligible' | 'archived' | 'forbidden' | 'gone' | 'generic';

export function shiftWriteErrorKey(error: unknown): ShiftWriteErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case SHIFT_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case SHIFT_ERROR_CODES.SHIFT_OVERLAP:
      return 'overlap';
    case SHIFT_ERROR_CODES.PERFORMER_NOT_ELIGIBLE:
      return 'notEligible';
    case SHIFT_ERROR_CODES.TEMPLATE_ARCHIVED:
      return 'archived';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'gone';
  return 'generic';
}

/** Offending dates (YYYY-MM-DD) the server listed for an overlap, else []. */
export function overlapDatesOf(error: unknown): string[] {
  return error instanceof ApiError ? (error.problem?.details?.dates ?? []) : [];
}

/** "2026-11-24" → "24/11" */
export const formatDayMonth = (date: string): string => `${date.slice(8, 10)}/${date.slice(5, 7)}`;

export function useSetShiftDay(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, workDate, version, templateIds }: SetShiftDayVars) =>
      unwrap(
        session.api().PUT('/branches/{branchId}/shifts/{userId}/{workDate}', {
          params: { path: { branchId, userId, workDate } },
          body: { version, templateIds },
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: SHIFTS_KEY }),
    onError: (error) => {
      if (shiftWriteErrorKey(error) === 'conflict')
        void client.invalidateQueries({ queryKey: SHIFTS_KEY });
    },
  });
}

export function useCopyShiftWeek(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CopyWeekBody) =>
      unwrap(
        session.api().POST('/branches/{branchId}/shifts/copy-week', {
          params: { path: { branchId } },
          body,
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: SHIFTS_KEY }),
    onError: (error) => {
      if (shiftWriteErrorKey(error) === 'conflict')
        void client.invalidateQueries({ queryKey: SHIFTS_KEY });
    },
  });
}

export function useBulkPutShifts(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ShiftBulkPut): Promise<ShiftBulkResult> =>
      unwrap(
        session.api().PUT('/branches/{branchId}/shifts/bulk', {
          params: { path: { branchId } },
          body,
        }),
      ),
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: SHIFTS_KEY }),
        client.invalidateQueries({ queryKey: TIME_OFF_KEY }),
        client.invalidateQueries({ queryKey: APPOINTMENTS_KEY }),
      ]),
    onError: (error) => {
      if (shiftWriteErrorKey(error) === 'conflict')
        void client.invalidateQueries({ queryKey: SHIFTS_KEY });
    },
  });
}
