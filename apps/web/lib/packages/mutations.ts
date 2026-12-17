'use client';
// S13-02b; invariants 2, 8: package writes of the "Liệu trình" tab. The API checks the permission
// and writes the audit row; nothing is retried, so one click sends at most one write.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { billingErrorKey } from '@/lib/billing/mutations';
import { PACKAGE_KEYS } from '@/lib/packages/queries';

type CreateBody = components['schemas']['CreateCustomerPackageBodyDto'];
type UpdateBody = components['schemas']['UpdateCustomerPackageBodyDto'];

const CODES = [
  'BRANCH_UNAVAILABLE',
  'PACKAGE_SERVICE_UNAVAILABLE',
  'PACKAGE_IN_USE',
  'PACKAGE_EXHAUSTED',
  'PACKAGE_NOT_ACTIVE',
  'PACKAGE_USAGE_ALREADY_REVERSED',
  'PACKAGE_USAGE_NOT_REVERSIBLE',
  'VERSION_CONFLICT',
] as const;
type PackageErrorKey =
  (typeof CODES)[number] | 'forbidden' | 'notFound' | 'invalid' | 'unknown' | 'generic';

/** Like `billingErrorKey` with the package codes. `unknown`: the write may have happened. */
export function packageErrorKey(error: unknown): PackageErrorKey {
  const base = billingErrorKey(error);
  if (base === 'forbidden' || base === 'notFound' || base === 'invalid' || base === 'unknown') {
    return base;
  }
  return CODES.find((code) => error instanceof ApiError && error.code === code) ?? 'generic';
}

/** Refetches the tab after success and failure alike: a failed write may still have landed. */
function usePackageMutation<TBody>(customerId: string, send: (body: TBody) => Promise<unknown>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: send,
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: PACKAGE_KEYS.all(customerId) });
    },
  });
}

export function useCreatePackage(id: string) {
  const session = useAuthSession();
  return usePackageMutation(id, (body: CreateBody) =>
    unwrap(session.api().POST('/customers/{id}/packages', { params: { path: { id } }, body })),
  );
}

export function useUpdatePackage(id: string) {
  const session = useAuthSession();
  return usePackageMutation(id, ({ packageId, body }: { packageId: string; body: UpdateBody }) =>
    unwrap(
      session.api().PATCH('/customers/{id}/packages/{pid}', {
        params: { path: { id, pid: packageId } },
        body,
      }),
    ),
  );
}

export function useCancelPackage(id: string) {
  const session = useAuthSession();
  return usePackageMutation(
    id,
    ({ packageId, reason, version }: { packageId: string; reason: string; version: number }) =>
      unwrap(
        session.api().POST('/customers/{id}/packages/{pid}/cancel', {
          params: { path: { id, pid: packageId } },
          body: { reason, version },
        }),
      ),
  );
}

export function useUsePackageSession(id: string) {
  const session = useAuthSession();
  return usePackageMutation(
    id,
    ({ packageId, itemId, reason }: { packageId: string; itemId: string; reason: string }) =>
      unwrap(
        session.api().POST('/customers/{id}/packages/{pid}/usages', {
          params: { path: { id, pid: packageId } },
          body: { itemId, reason },
        }),
      ),
  );
}

export function useReverseUsage(id: string) {
  const session = useAuthSession();
  return usePackageMutation(
    id,
    ({ packageId, usageId, reason }: { packageId: string; usageId: string; reason: string }) =>
      unwrap(
        session.api().POST('/customers/{id}/packages/{pid}/usages/{uid}/reverse', {
          params: { path: { id, pid: packageId, uid: usageId } },
          body: { reason },
        }),
      ),
  );
}
