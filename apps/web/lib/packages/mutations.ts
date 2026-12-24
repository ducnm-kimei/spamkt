'use client';
// S13-02b; invariants 2, 8: package writes of the "Liệu trình" tab. The API checks the permission
// and writes the audit row; nothing is retried, so one click sends at most one write.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { billingErrorKey } from '@/lib/billing/mutations';
import { BILLING_KEYS } from '@/lib/billing/queries';
import { PACKAGE_KEYS } from '@/lib/packages/queries';

type CreateBody = components['schemas']['CreateCustomerPackageBodyDto'];
type SaleBody = components['schemas']['CustomerPackageSaleBodyDto'];
type UpdateBody = components['schemas']['UpdateCustomerPackageBodyDto'];
type ConvertBody = components['schemas']['ConvertCustomerPackageBodyDto'];

const CODES = [
  'BRANCH_UNAVAILABLE',
  'PACKAGE_SERVICE_UNAVAILABLE',
  'PACKAGE_IN_USE',
  'PACKAGE_PRICED',
  'PACKAGE_EXHAUSTED',
  'PACKAGE_NOT_ACTIVE',
  'PACKAGE_USAGE_ALREADY_REVERSED',
  'PACKAGE_USAGE_NOT_REVERSIBLE',
  'PACKAGE_ORDER_UNPAID',
  'PACKAGE_NOT_CONVERTIBLE',
  'PACKAGE_SESSIONS_INSUFFICIENT',
  'PACKAGE_CONVERSION_BALANCE_USED',
  'VERSION_CONFLICT',
  'ORDER_PACKAGE_UNAVAILABLE',
  'ORDER_PACKAGE_ALREADY_SOLD',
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

/** What the create dialog sends: the package alone, or with an order (and a payment). */
export type CreatePackageInput =
  { sale: null; body: CreateBody } | { sale: Omit<SaleBody, 'package'>; body: CreateBody };

/** S20-03c: one write per click. Refetches packages, orders, payments, debt and timeline after
 * success and failure alike: a failed write may still have landed. */
export function useCreatePackageSale(id: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ sale, body }: CreatePackageInput): Promise<unknown> =>
      sale === null
        ? unwrap(session.api().POST('/customers/{id}/packages', { params: { path: { id } }, body }))
        : unwrap(
            session.api().POST('/customers/{id}/package-sales', {
              params: { path: { id } },
              body: { ...sale, package: body },
            }),
          ),
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: PACKAGE_KEYS.all(id) });
      void client.invalidateQueries({ queryKey: BILLING_KEYS.all(id) });
      void client.invalidateQueries({ queryKey: ['customers', 'debtors'] });
      void client.invalidateQueries({ queryKey: ['customers', 'timeline', id] });
    },
  });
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

/** S33-05b: sessions become balance (or come back), so the billing reads and the timeline are
 * refetched too, after success and failure alike. */
function useConversionMutation<TBody>(id: string, send: (body: TBody) => Promise<unknown>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: send,
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: PACKAGE_KEYS.all(id) });
      void client.invalidateQueries({ queryKey: BILLING_KEYS.all(id) });
      void client.invalidateQueries({ queryKey: ['customers', 'timeline', id] });
    },
  });
}

export function useConvertSessions(id: string) {
  const session = useAuthSession();
  return useConversionMutation(
    id,
    ({ packageId, body }: { packageId: string; body: ConvertBody }) =>
      unwrap(
        session.api().POST('/customers/{id}/packages/{pid}/convert', {
          params: { path: { id, pid: packageId } },
          body,
        }),
      ),
  );
}

/** S33-05e: undoes one conversion, all of its sessions. */
export function useReverseConversion(id: string) {
  const session = useAuthSession();
  return useConversionMutation(
    id,
    ({ packageId, usageId, reason }: { packageId: string; usageId: string; reason: string }) =>
      unwrap(
        session.api().POST('/customers/{id}/packages/{pid}/conversions/{uid}/reverse', {
          params: { path: { id, pid: packageId, uid: usageId } },
          body: { reason },
        }),
      ),
  );
}
