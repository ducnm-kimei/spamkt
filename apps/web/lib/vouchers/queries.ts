'use client';
// S32-06b: the voucher catalogue (booking.settings at scope all) and the options a seller picks from
// (customer.order). The API checks both on every call.
import { VOUCHER_ERROR_CODES, type VoucherCreate, type VoucherUpdate } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

const ALL = ['vouchers'] as const;
export const VOUCHER_KEYS = {
  all: ALL,
  options: [...ALL, 'options'] as const,
  catalog: [...ALL, 'catalog'] as const,
};

export function useVoucherOptions(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: VOUCHER_KEYS.options,
    enabled,
    retry: false,
    queryFn: async () => (await unwrap(session.api().GET('/voucher-options'))).items,
  });
}

/** Active and archived vouchers. */
export function useVoucherCatalog() {
  const session = useAuthSession();
  return useQuery({
    queryKey: VOUCHER_KEYS.catalog,
    retry: false,
    queryFn: async () =>
      (
        await unwrap(
          session.api().GET('/vouchers', { params: { query: { includeArchived: 'true' } } }),
        )
      ).items,
  });
}

/** Refetches after success and failure alike: a failed write may still have landed. */
function useVoucherMutation<TBody>(send: (body: TBody) => Promise<unknown>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: send,
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: VOUCHER_KEYS.all });
    },
  });
}

export function useCreateVoucher() {
  const session = useAuthSession();
  return useVoucherMutation((body: VoucherCreate) =>
    unwrap(session.api().POST('/vouchers', { body })),
  );
}

export function useUpdateVoucher() {
  const session = useAuthSession();
  return useVoucherMutation(({ id, ...body }: VoucherUpdate & { id: string }) =>
    unwrap(session.api().PATCH('/vouchers/{id}', { params: { path: { id } }, body })),
  );
}

export type VoucherErrorKey =
  'conflict' | 'nameTaken' | 'limit' | 'archived' | 'forbidden' | 'gone' | 'invalid' | 'generic';

export function voucherErrorKey(error: unknown): VoucherErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case VOUCHER_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case VOUCHER_ERROR_CODES.VOUCHER_NAME_TAKEN:
      return 'nameTaken';
    case VOUCHER_ERROR_CODES.VOUCHER_LIMIT_REACHED:
      return 'limit';
    case VOUCHER_ERROR_CODES.VOUCHER_ARCHIVED:
      return 'archived';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'gone';
  if (error.status === 400) return 'invalid';
  return 'generic';
}
