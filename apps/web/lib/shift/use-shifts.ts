import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Hours } from '@/lib/booking/hours';

export const SHIFT_COVERAGE_PATH = '/branches/{branchId}/booking-settings/shift-coverage';
export type ShiftCoverage = components['schemas']['ShiftCoverageDto'];
type PutBody = components['schemas']['PutBranchBookingSettingsBodyDto'];

export function buildUseShiftsBody(hours: Hours, useShifts: boolean): PutBody {
  return {
    version: hours.version,
    minLeadMinutes: hours.minLeadMinutes,
    maxAdvanceDays: hours.maxAdvanceDays,
    slotStepMinutes: hours.slotStepMinutes,
    openingHours: hours.openingHours,
    closures: hours.closures,
    useShifts,
  };
}

export const coverageGaps = (
  coverage: Pick<ShiftCoverage, 'performersWithoutShift' | 'uncoveredDays'>,
) => ({
  people: coverage.performersWithoutShift,
  days: coverage.uncoveredDays.length,
});

export const useShiftsErrorKey = bookingErrorKey;

type Api = ReturnType<ReturnType<typeof useAuthSession>['api']>;

export function fetchCoverage(api: Api, branchId: string): Promise<ShiftCoverage> {
  return unwrap(api.GET(SHIFT_COVERAGE_PATH, { params: { path: { branchId } } }));
}
