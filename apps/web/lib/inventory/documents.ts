'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { STOCK_KEY } from './stock';

export const DOCUMENTS_KEY = [...STOCK_KEY, 'documents'] as const;

export function usePostStockDocument() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      key,
      body,
    }: {
      key: string;
      body: components['schemas']['StockDocumentBodyDto'];
    }) =>
      unwrap(
        session.api().POST('/inventory/documents', {
          params: { header: { 'Idempotency-Key': key } },
          body,
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: STOCK_KEY }),
  });
}
