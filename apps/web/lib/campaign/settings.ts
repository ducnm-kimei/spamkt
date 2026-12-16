// S6-14b: the Settings -> Campaign model. Options mirror campaignSettingsSchema (@spamkt/shared);
// the server still decides (422), these only keep out-of-bounds values out of the form.
import { CAMPAIGN_ERROR_CODES } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

export type CampaignSettings = components['schemas']['CampaignSettingsDto'];
export type CampaignSettingsPatch = components['schemas']['CampaignSettingsPatchDto'];
export type CampaignDraft = {
  sendWindowStart: string;
  sendWindowEnd: string;
  maxPerCustomer7d: number;
  autoPauseErrorPct: number;
};

export const CAMPAIGN_SETTINGS_KEY = ['settings', 'campaign'] as const;

export function useCampaignSettings(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: CAMPAIGN_SETTINGS_KEY,
    queryFn: () => unwrap(session.api().GET('/tenant/campaign')),
    enabled,
    retry: false,
  });
}

export function usePatchCampaignSettings() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CampaignSettingsPatch) =>
      unwrap(session.api().PATCH('/tenant/campaign', { body })),
    onSuccess: (response) => client.setQueryData(CAMPAIGN_SETTINGS_KEY, response),
  });
}

const hm = (from: number, to: number): string[] =>
  Array.from({ length: (to - from) / 30 + 1 }, (_, i) => {
    const minutes = from + i * 30;
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${minutes % 60 === 0 ? '00' : '30'}`;
  });

export const START_OPTIONS = hm(8 * 60, 19 * 60 + 30);
export const END_OPTIONS = hm(8 * 60 + 30, 21 * 60);
export const PER_CUSTOMER_OPTIONS = [1, 2];
export const ERROR_PCT_OPTIONS = [5, 6, 7, 8, 9, 10];

/** The options plus a value the server holds that is off the grid (e.g. 08:15), sorted. */
export function withCurrent<T extends string | number>(options: readonly T[], current: T): T[] {
  return options.includes(current) ? [...options] : [...options, current].sort();
}

export function endOptionsAfter(start: string, current: string): string[] {
  return withCurrent(END_OPTIONS, current).filter((value) => value > start);
}

export function buildPatch(base: CampaignDraft, draft: CampaignDraft): CampaignSettingsPatch {
  const patch: CampaignSettingsPatch = {};
  if (draft.sendWindowStart !== base.sendWindowStart) patch.sendWindowStart = draft.sendWindowStart;
  if (draft.sendWindowEnd !== base.sendWindowEnd) patch.sendWindowEnd = draft.sendWindowEnd;
  if (draft.maxPerCustomer7d !== base.maxPerCustomer7d)
    patch.maxPerCustomer7d = draft.maxPerCustomer7d;
  if (draft.autoPauseErrorPct !== base.autoPauseErrorPct)
    patch.autoPauseErrorPct = draft.autoPauseErrorPct;
  return patch;
}

export type CampaignSettingsErrorKey = 'disabled' | 'invalid' | 'forbidden' | 'generic';

export function campaignSettingsErrorKey(error: unknown): CampaignSettingsErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === CAMPAIGN_ERROR_CODES.CAMPAIGN_DISABLED) return 'disabled';
  if (error.code === 'CAMPAIGN_SETTINGS_INVALID') return 'invalid';
  return error.status === 403 ? 'forbidden' : 'generic';
}
