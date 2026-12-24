'use client';

import {
  CUSTOMER_IMPORT_ERROR_CODES,
  CUSTOMER_IMPORT_ROW_ERRORS,
  type CustomerImportPreview,
  type CustomerImportRowError,
  type CustomerImportStatus,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { API_BASE_URL, ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const XLSX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_POLL_MS = 2000;

export type ImportProblem =
  'fileInvalid' | 'limit' | 'expired' | 'inProgress' | 'forbidden' | 'generic';

export function importProblem(error: unknown): ImportProblem {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case CUSTOMER_IMPORT_ERROR_CODES.IMPORT_FILE_INVALID:
      return 'fileInvalid';
    case CUSTOMER_IMPORT_ERROR_CODES.IMPORT_LIMIT:
      return 'limit';
    case CUSTOMER_IMPORT_ERROR_CODES.IMPORT_EXPIRED:
      return 'expired';
    case CUSTOMER_IMPORT_ERROR_CODES.IMPORT_IN_PROGRESS:
      return 'inProgress';
    default:
      return error.status === 403 || error.status === 404 ? 'forbidden' : 'generic';
  }
}

/** Metadata is only an early hint; the server validates the workbook and decides every row. */
export function checkImportFile(file: { name: string; size: number }): 'fileInvalid' | null {
  return /\.xlsx$/i.test(file.name) && file.size >= 1 && file.size <= IMPORT_MAX_BYTES
    ? null
    : 'fileInvalid';
}

export function groupRowErrors(
  errors: readonly CustomerImportPreview['errors'][number][],
): { code: CustomerImportRowError; count: number }[] {
  const counts = new Map<CustomerImportRowError, number>();
  for (const { code } of errors) counts.set(code, (counts.get(code) ?? 0) + 1);
  return CUSTOMER_IMPORT_ROW_ERRORS.flatMap((code) => {
    const count = counts.get(code);
    return count ? [{ code, count }] : [];
  });
}

export function isImportFinished(status: CustomerImportStatus['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'expired';
}

export function useImportTemplate() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: async () => {
      // The JSON-only API client rejects this binary response, so use the same session directly.
      const res = await session.fetch(`${API_BASE_URL}/customers/imports/template`);
      await saveXlsx(res, 'mau-nhap-khach.xlsx');
    },
  });
}

/** Saves a binary answer as `name`. */
export async function saveXlsx(res: Response, name: string): Promise<void> {
  if (!res.ok) throw ApiError.fromResponse(res, await res.json().catch(() => null));
  const url = URL.createObjectURL(await res.blob());
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  try {
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
}

export function useImportPreview() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: (file: File): Promise<CustomerImportPreview> =>
      unwrap(
        session.api().POST('/customers/imports', {
          body: file as unknown as string,
          bodySerializer: (body) => body as never,
          headers: { 'Content-Type': XLSX_MEDIA_TYPE },
          params: {},
        }),
      ),
  });
}

export function useConfirmImport() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(session.api().POST('/customers/imports/{id}/confirm', { params: { path: { id } } })),
  });
}

export function useImportStatus(id: string | null) {
  const session = useAuthSession();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['customers', 'import', id],
    enabled: id !== null,
    retry: false,
    queryFn: () =>
      unwrap(session.api().GET('/customers/imports/{id}', { params: { path: { id: id ?? '' } } })),
    refetchInterval: (current) =>
      current.state.error || (current.state.data && isImportFinished(current.state.data.status))
        ? false
        : IMPORT_POLL_MS,
  });
  useEffect(() => {
    if (query.data?.status !== 'completed') return;
    void client.invalidateQueries({ queryKey: ['customers', 'list'] });
    void client.invalidateQueries({ queryKey: ['customers', 'duplicates'] });
  }, [client, id, query.data?.status]);
  return query;
}
