'use client';

import {
  PRODUCT_IMPORT_ERROR_CODES,
  PRODUCT_IMPORT_ROW_ERRORS,
  type ProductImportPreview,
  type ProductImportRowError,
} from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { API_BASE_URL, ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { XLSX_MEDIA_TYPE, importProblem, type ImportProblem } from '@/lib/customers/import';
import { ALERTS_KEY } from '@/lib/inventory/alerts';
import { PRODUCTS_KEY } from '@/lib/inventory/products';
import { STOCK_KEY } from '@/lib/inventory/stock';

export type ProductImportProblem = ImportProblem | 'alreadyApplied' | 'nothingToApply';

export function productImportProblem(error: unknown): ProductImportProblem {
  if (error instanceof ApiError) {
    if (error.code === PRODUCT_IMPORT_ERROR_CODES.IMPORT_ALREADY_APPLIED) return 'alreadyApplied';
    if (error.code === PRODUCT_IMPORT_ERROR_CODES.IMPORT_NOTHING_TO_APPLY) return 'nothingToApply';
  }
  return importProblem(error);
}

export function groupProductRowErrors(
  errors: readonly ProductImportPreview['errors'][number][],
): { code: ProductImportRowError; count: number }[] {
  const counts = new Map<ProductImportRowError, number>();
  for (const { code } of errors) counts.set(code, (counts.get(code) ?? 0) + 1);
  return PRODUCT_IMPORT_ROW_ERRORS.flatMap((code) => {
    const count = counts.get(code);
    return count ? [{ code, count }] : [];
  });
}

export function useProductImportTemplate() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: async () => {
      // The JSON-only API client rejects this binary response, so use the same session directly.
      const res = await session.fetch(`${API_BASE_URL}/inventory/product-imports/template`);
      if (!res.ok) throw ApiError.fromResponse(res, await res.json().catch(() => null));
      const url = URL.createObjectURL(await res.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'mau-nhap-san-pham-ton-dau-ky.xlsx';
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

export function useProductImportPreview() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: (file: File): Promise<ProductImportPreview> =>
      unwrap(
        session.api().POST('/inventory/product-imports', {
          body: file as unknown as string,
          bodySerializer: (body) => body as never,
          headers: { 'Content-Type': XLSX_MEDIA_TYPE },
          params: {},
        }),
      ),
  });
}

export function useConfirmProductImport() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(
        session.api().POST('/inventory/product-imports/{id}/confirm', {
          params: { path: { id } },
        }),
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: PRODUCTS_KEY });
      void client.invalidateQueries({ queryKey: STOCK_KEY });
      void client.invalidateQueries({ queryKey: ALERTS_KEY });
    },
    onError: (error) => {
      if (productImportProblem(error) !== 'alreadyApplied') return;
      void client.invalidateQueries({ queryKey: PRODUCTS_KEY });
      void client.invalidateQueries({ queryKey: STOCK_KEY });
      void client.invalidateQueries({ queryKey: ALERTS_KEY });
    },
  });
}
