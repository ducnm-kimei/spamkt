'use client';

import {
  BRANCH_LIST_MAX_LIMIT,
  LOGO_CONTENT_TYPES,
  PORTAL_ERROR_CODES,
  PORTAL_SETTINGS_FIELDS,
  type PortalSettings,
  type PortalSettingsBody,
  type PortalAssetKind,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';

export const PORTAL_KEYS = {
  all: ['settings', 'portal'] as const,
  view: ['settings', 'portal', 'view'] as const,
};
export type SettingsPatch = Partial<Omit<PortalSettingsBody, 'version'>>;
export class AssetStorageError extends Error {}

export function nationalPhone(e164: string | null): string {
  return (e164 ?? '').replace(/^\+84/, '0');
}

export function foldVi(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/đ/g, 'd');
}

// A strict end assertion also rejects a trailing newline (unlike JavaScript's $).
export const ZALO_URL = /^https:\/\/zalo\.me\/\S+(?![\s\S])/;
export type PortalView =
  operations['putPortalBranch']['responses'][200]['content']['application/json'];
export type PortalBranchRow = PortalView['branches'][number];
export type PortalServiceRow = PortalView['services'][number];
export type PortalPackageRow = PortalView['packages'][number];
export type PortalProductRow = PortalView['products'][number];
type BranchBody = operations['putPortalBranch']['requestBody']['content']['application/json'];
type ServiceBody = operations['putPortalService']['requestBody']['content']['application/json'];
type PackageBody = operations['putPortalPackage']['requestBody']['content']['application/json'];
type ProductBody = operations['putPortalProduct']['requestBody']['content']['application/json'];

export const portalReloadError = (error: unknown): ApiError | null =>
  error instanceof ApiError && (error.status === 409 || error.status === 404) ? error : null;

export function useBranchPhones() {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...PORTAL_KEYS.all, 'branch-phones'],
    retry: false,
    queryFn: async () => {
      const phones = new Map<string, string | null>();
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const data = await unwrap(
          session.api().GET('/branches', {
            params: {
              query: {
                status: 'active',
                limit: BRANCH_LIST_MAX_LIMIT,
                ...(cursor ? { cursor } : {}),
              },
            },
          }),
        );
        data.items.forEach((branch) => phones.set(branch.id, branch.phone));
        if (!data.nextCursor) break;
        cursor = data.nextCursor;
      }
      return phones;
    },
  });
}

function usePublicationMutation<T>(mutationFn: (variables: T) => Promise<PortalView>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (data) => client.setQueryData(PORTAL_KEYS.view, data),
    onError: async (error) => {
      if (portalReloadError(error)) await client.invalidateQueries({ queryKey: PORTAL_KEYS.view });
    },
  });
}

export function useUpdatePortalBranch() {
  const session = useAuthSession();
  return usePublicationMutation(({ branchId, ...body }: BranchBody & { branchId: string }) =>
    unwrap(
      session
        .api()
        .PUT('/portal-settings/branches/{branchId}', { params: { path: { branchId } }, body }),
    ),
  );
}

export function useUpdatePortalService() {
  const session = useAuthSession();
  return usePublicationMutation(({ serviceId, ...body }: ServiceBody & { serviceId: string }) =>
    unwrap(
      session
        .api()
        .PUT('/portal-settings/services/{serviceId}', { params: { path: { serviceId } }, body }),
    ),
  );
}

export function useUpdatePortalPackage() {
  const session = useAuthSession();
  return usePublicationMutation(({ packageId, ...body }: PackageBody & { packageId: string }) =>
    unwrap(
      session
        .api()
        .PUT('/portal-settings/packages/{packageId}', { params: { path: { packageId } }, body }),
    ),
  );
}

export function useUpdatePortalProduct() {
  const session = useAuthSession();
  return usePublicationMutation(({ productId, ...body }: ProductBody & { productId: string }) =>
    unwrap(
      session
        .api()
        .PUT('/portal-settings/products/{productId}', { params: { path: { productId } }, body }),
    ),
  );
}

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

export function useUploadPortalAsset() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      kind,
      file,
      version,
    }: {
      kind: PortalAssetKind;
      file: File;
      version: number;
    }) => {
      const api = session.api();
      const slot = await unwrap(
        api.POST('/portal-settings/asset-uploads', {
          body: { kind, contentType: file.type as (typeof LOGO_CONTENT_TYPES)[number] },
        }),
      );
      const form = new FormData();
      for (const [key, value] of Object.entries(slot.fields)) form.append(key, value);
      form.append('file', file);
      const stored = await fetch(slot.url, { method: 'POST', body: form }).catch(() => null);
      if (!stored?.ok) throw new AssetStorageError();
      return unwrap(
        api.POST('/portal-settings/assets', { body: { kind, uploadKey: slot.uploadKey, version } }),
      );
    },
    onSuccess: (data) => client.setQueryData(PORTAL_KEYS.view, data),
    onError: (error) => {
      if (portalErrorKey(error) === 'conflict')
        void client.invalidateQueries({ queryKey: PORTAL_KEYS.view });
    },
  });
}

export function useRemovePortalAsset() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { kind: PortalAssetKind; version: number }) =>
      unwrap(session.api().POST('/portal-settings/assets/remove', { body })),
    onSuccess: (data) => client.setQueryData(PORTAL_KEYS.view, data),
    onError: (error) => {
      if (portalErrorKey(error) === 'conflict')
        void client.invalidateQueries({ queryKey: PORTAL_KEYS.view });
    },
  });
}

export function portalErrorKey(
  error: unknown,
):
  | 'conflict'
  | 'sender'
  | 'disabled'
  | 'forbidden'
  | 'invalid'
  | 'assetInvalid'
  | 'notUploaded'
  | 'notSaved'
  | 'phone'
  | 'generic' {
  if (error instanceof ApiError && error.code === 'INVALID_PHONE') return 'phone';
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === PORTAL_ERROR_CODES.VERSION_CONFLICT) return 'conflict';
  if (
    (error.status === 400 || error.status === 422) &&
    error.code === PORTAL_ERROR_CODES.PORTAL_ASSET_INVALID
  )
    return 'assetInvalid';
  if (error.status === 409 && error.code === PORTAL_ERROR_CODES.PORTAL_ASSET_NOT_UPLOADED)
    return 'notUploaded';
  if (error.status === 409 && error.code === PORTAL_ERROR_CODES.PORTAL_SETTINGS_NOT_SAVED)
    return 'notSaved';
  if (error.code === PORTAL_ERROR_CODES.PORTAL_SENDER_INVALID || error.status === 404)
    return 'sender';
  if (error.code === PORTAL_ERROR_CODES.PORTAL_DISABLED) return 'disabled';
  if (error.status === 403) return 'forbidden';
  if (error.status === 400 || error.status === 422) return 'invalid';
  return 'generic';
}
