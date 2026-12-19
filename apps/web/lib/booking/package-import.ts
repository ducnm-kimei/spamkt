'use client';

import {
  SERVICE_PACKAGE_ERROR_CODES,
  SERVICE_PACKAGE_IMPORT_ROW_ERRORS,
  type ServicePackageImportPreview,
  type ServicePackageImportRowError,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { API_BASE_URL, ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { BOOKING_KEYS } from '@/lib/booking/access';
import { invalidatePackageCatalog } from '@/lib/booking/package-catalog';
import {
  IMPORT_POLL_MS,
  XLSX_MEDIA_TYPE,
  importProblem,
  isImportFinished,
  type ImportProblem,
} from '@/lib/customers/import';

export type PackageImportProblem = ImportProblem | 'nameTaken' | 'conflict';

export function packageImportProblem(error: unknown): PackageImportProblem {
  if (error instanceof ApiError) {
    if (error.code === SERVICE_PACKAGE_ERROR_CODES.SERVICE_PACKAGE_NAME_TAKEN) return 'nameTaken';
    if (error.code === SERVICE_PACKAGE_ERROR_CODES.VERSION_CONFLICT) return 'conflict';
  }
  return importProblem(error);
}

export function groupPackageRowErrors(
  errors: readonly ServicePackageImportPreview['errors'][number][],
): { code: ServicePackageImportRowError; count: number }[] {
  const counts = new Map<ServicePackageImportRowError, number>();
  for (const { code } of errors) counts.set(code, (counts.get(code) ?? 0) + 1);
  return SERVICE_PACKAGE_IMPORT_ROW_ERRORS.flatMap((code) => {
    const count = counts.get(code);
    return count ? [{ code, count }] : [];
  });
}

export function usePackageImportTemplate() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: async () => {
      // The JSON-only API client rejects this binary response, so use the same session directly.
      const res = await session.fetch(`${API_BASE_URL}/service-packages/imports/template`);
      if (!res.ok) throw ApiError.fromResponse(res, await res.json().catch(() => null));
      const url = URL.createObjectURL(await res.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'mau-nhap-goi-dich-vu.xlsx';
      try {
        document.body.append(anchor);
        anchor.click();
      } finally {
        anchor.remove();
        URL.revokeObjectURL(url);
      }
    },
  });
}

export function usePackageImportPreview() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: (file: File): Promise<ServicePackageImportPreview> =>
      unwrap(
        session.api().POST('/service-packages/imports', {
          body: file as unknown as string,
          bodySerializer: (body) => body as never,
          headers: { 'Content-Type': XLSX_MEDIA_TYPE },
          params: {},
        }),
      ),
  });
}

export function useConfirmPackageImport() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(
        session.api().POST('/service-packages/imports/{id}/confirm', { params: { path: { id } } }),
      ),
  });
}

export function usePackageImportStatus(id: string | null) {
  const session = useAuthSession();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...BOOKING_KEYS.all, 'service-package-imports', id],
    enabled: id !== null,
    retry: false,
    queryFn: () =>
      unwrap(
        session.api().GET('/service-packages/imports/{id}', { params: { path: { id: id ?? '' } } }),
      ),
    refetchInterval: (current) =>
      current.state.error || (current.state.data && isImportFinished(current.state.data.status))
        ? false
        : IMPORT_POLL_MS,
  });
  useEffect(() => {
    if (query.data?.status !== 'completed') return;
    void invalidatePackageCatalog(client);
  }, [client, id, query.data?.status]);
  return query;
}
