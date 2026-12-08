'use client';

import {
  PORTAL_ERROR_CODES,
  PORTAL_SETTINGS_FIELDS,
  type PortalSettings,
  type PortalSettingsBody,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';

export const PORTAL_KEYS = {
  all: ['settings', 'portal'] as const,
  view: ['settings', 'portal', 'view'] as const,
};
export type SettingsPatch = Partial<Omit<PortalSettingsBody, 'version'>>;

export function usePortalSettingsQuery(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: PORTAL_KEYS.view,
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: false,
    queryFn: ({ signal }) => unwrap(session.api().GET('/portal-settings', { signal })),
  });
}

export function usePortalAvailability(
  me: Me | undefined,
): 'pending' | 'enabled' | 'disabled' | 'denied' | 'error' {
  const authorized = me !== undefined && can(me, 'portal.settings');
  const query = usePortalSettingsQuery(authorized);
  if (!authorized) return 'denied';
  if (query.isPending) return 'pending';
  if (!query.isError) return 'enabled';
  if (query.error instanceof ApiError && query.error.status === 403) {
    return query.error.code === PORTAL_ERROR_CODES.PORTAL_DISABLED ? 'disabled' : 'denied';
  }
  return 'error';
}

export function buildSettingsBody(
  settings: PortalSettings,
  patch: SettingsPatch,
): PortalSettingsBody {
  const values = { ...settings, ...patch };
  // Deliberately whitelist write fields: read-only media URLs never enter a PUT body.
  return {
    ...Object.fromEntries(PORTAL_SETTINGS_FIELDS.map((key) => [key, values[key]])),
    version: settings.version,
    displayName: values.displayName.trim(),
    primaryColor: values.primaryColor.toLowerCase(),
    intro: values.intro === '' ? null : values.intro,
    visitReminderText: values.visitReminderText === '' ? null : values.visitReminderText,
  } as PortalSettingsBody;
}

export function hasChanges(settings: PortalSettings, patch: SettingsPatch): boolean {
  const before = buildSettingsBody(settings, {});
  const after = buildSettingsBody(settings, patch);
  return PORTAL_SETTINGS_FIELDS.some((key) => before[key] !== after[key]);
}

export function useUpdatePortalSettings() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ settings, patch }: { settings: PortalSettings; patch: SettingsPatch }) =>
      unwrap(session.api().PUT('/portal-settings', { body: buildSettingsBody(settings, patch) })),
    onSuccess: (data) => client.setQueryData(PORTAL_KEYS.view, data),
  });
}

export function portalErrorKey(
  error: unknown,
): 'conflict' | 'sender' | 'disabled' | 'forbidden' | 'invalid' | 'generic' {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === PORTAL_ERROR_CODES.VERSION_CONFLICT) return 'conflict';
  if (error.code === PORTAL_ERROR_CODES.PORTAL_SENDER_INVALID || error.status === 404)
    return 'sender';
  if (error.code === PORTAL_ERROR_CODES.PORTAL_DISABLED) return 'disabled';
  if (error.status === 403) return 'forbidden';
  if (error.status === 400 || error.status === 422) return 'invalid';
  return 'generic';
}
