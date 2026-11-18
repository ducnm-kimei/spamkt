import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
export type Hours = components['schemas']['BranchBookingSettingsDto'];
type PutBody = components['schemas']['PutBranchBookingSettingsBodyDto'];
const SETTINGS_PATH = '/branches/{branchId}/booking-settings';
export const DEFAULT_RANGE = { opensAt: '08:00', closesAt: '20:00' } as const;
export type DayDraft = { open: boolean; ranges: { opensAt: string; closesAt: string }[] };
export type HoursDraft = Omit<PutBody, 'version' | 'openingHours'> & { days: DayDraft[] };
export const toDayDrafts = (hours: Hours['openingHours']): DayDraft[] =>
  Array.from({ length: 7 }, (_, index) => {
    const ranges = hours
      .filter((row) => row.weekday === index + 1)
      .map(({ opensAt, closesAt }) => ({ opensAt, closesAt }));
    return { open: ranges.length > 0, ranges };
  });
export const toOpeningHours = (days: DayDraft[]): Hours['openingHours'] =>
  days
    .flatMap((day, index) =>
      day.open ? day.ranges.map((range) => ({ weekday: index + 1, ...range })) : [],
    )
    .sort((a, b) => a.weekday - b.weekday || a.opensAt.localeCompare(b.opensAt));
export function buildPutBody(version: number, draft: HoursDraft): PutBody {
  const { minLeadMinutes, maxAdvanceDays, slotStepMinutes, closures, days } = draft;
  return {
    version,
    minLeadMinutes,
    maxAdvanceDays,
    slotStepMinutes,
    openingHours: toOpeningHours(days),
    closures,
  };
}
export const hoursKey = (branchId: string) => ['settings', 'booking', 'hours', branchId] as const;
export function useBranchHours(branchId: string) {
  const session = useAuthSession();
  const params = { path: { branchId } };
  return useQuery({
    queryKey: hoursKey(branchId),
    queryFn: ({ signal }) => unwrap(session.api().GET(SETTINGS_PATH, { params, signal })),
  });
}
export function usePutBranchHours(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  const params = { path: { branchId } };
  return useMutation({
    mutationFn: (body: PutBody) => unwrap(session.api().PUT(SETTINGS_PATH, { params, body })),
    onSuccess: (data) => client.setQueryData(hoursKey(branchId), data),
  });
}
