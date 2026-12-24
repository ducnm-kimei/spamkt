'use client';
// S20-01c; invariants 2, 8: order and payment writes of the "Đơn & thu" tab. The API checks the
// permission and writes the audit row; nothing is retried, so one click sends at most one write.
import { useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useRef } from 'react';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { BILLING_KEYS } from '@/lib/billing/queries';
import { STOCK_KEY } from '@/lib/inventory/stock';

type OrderBody = components['schemas']['CreateCustomerOrderBodyDto'];
type PaymentBody = components['schemas']['RecordCustomerPaymentBodyDto'];
type CancelBody = components['schemas']['CancelCustomerOrderBodyDto'];
type ReverseBody = components['schemas']['ReverseCustomerPaymentBodyDto'];
type ReturnBody = components['schemas']['CreateOrderReturnBodyDto'];

/** Whole dong, optionally grouped by "." or " ". Anything else is null, never a rounded amount. */
export function parseVnd(text: string): number | null {
  const value = text.trim();
  if (!/^(\d+|\d{1,3}([. ]\d{3})+)$/.test(value)) return null;
  const amount = Number(value.replace(/[. ]/g, ''));
  return Number.isSafeInteger(amount) ? amount : null;
}

const CODES = [
  'BRANCH_UNAVAILABLE',
  'ORDER_SERVICE_UNAVAILABLE',
  'ORDER_PACKAGE_UNAVAILABLE',
  'ORDER_PACKAGE_ALREADY_SOLD',
  'ORDER_CUSTOMER_MISMATCH',
  'ORDER_NOT_EDITABLE',
  'PAYMENT_ALREADY_REVERSED',
  'PAYMENT_NOT_REVERSIBLE',
  'PAYMENT_CREDIT_IN_USE',
  'CREDIT_INSUFFICIENT',
  'CREDIT_EXCEEDS_REMAINING',
  'ORDER_VOUCHER_UNAVAILABLE',
  'ORDER_VOUCHER_PRICE_CHANGED',
  'ORDER_VOUCHER_MIXED',
  'VOUCHER_IN_USE',
  'VOUCHER_VOIDED',
  'VOUCHER_EXPIRED',
  'ORDER_RETURN_UNPAID',
  'RETURN_ITEM_NOT_FOUND',
  'RETURN_ITEM_NOT_RETURNABLE',
  'RETURN_HANDLING_INVALID',
  'RETURN_QUANTITY_EXCEEDED',
  'IDEMPOTENCY_KEY_REUSED',
  'PRODUCT_ARCHIVED',
  'WAREHOUSE_ARCHIVED',
] as const;
type BillingErrorKey =
  (typeof CODES)[number] | 'forbidden' | 'notFound' | 'invalid' | 'unknown' | 'generic';

/** `unknown`: the write may have happened (network failure or server error). */
export function billingErrorKey(error: unknown): BillingErrorKey {
  if (!(error instanceof ApiError) || error.status >= 500) return 'unknown';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.status === 400) return 'invalid';
  return CODES.find((code) => code === error.code) ?? 'generic';
}

/** Active services only (no `includeArchived`): an archived one cannot be sold. */
export function useServiceOptions() {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['customers', 'billing', 'services'],
    retry: false,
    queryFn: async () => (await unwrap(session.api().GET('/services'))).items,
  });
}

/** Refetches the tab after success and failure alike: a failed write may still have landed. */
function useBillingMutation<TBody>(
  customerId: string,
  send: (body: TBody) => Promise<unknown>,
  alsoStale: readonly QueryKey[] = [],
) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: send,
    retry: false,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: BILLING_KEYS.all(customerId) });
      void client.invalidateQueries({ queryKey: ['customers', 'debtors'] });
      for (const queryKey of alsoStale) void client.invalidateQueries({ queryKey });
    },
  });
}

export function useCreateOrder(id: string) {
  const session = useAuthSession();
  return useBillingMutation(id, (body: OrderBody) =>
    unwrap(session.api().POST('/customers/{id}/orders', { params: { path: { id } }, body })),
  );
}

export function useRecordPayment(id: string) {
  const session = useAuthSession();
  return useBillingMutation(id, (body: PaymentBody) =>
    unwrap(session.api().POST('/customers/{id}/payments', { params: { path: { id } }, body })),
  );
}

export function useCancelOrder(id: string) {
  const session = useAuthSession();
  return useBillingMutation(
    id,
    ({ orderId, reason, reversePayments }: CancelBody & { orderId: string }) =>
      unwrap(
        session.api().POST('/customers/{id}/orders/{oid}/cancel', {
          params: { path: { id, oid: orderId } },
          body: reversePayments ? { reason, reversePayments: true } : { reason },
        }),
      ),
  );
}

export function useReversePayment(id: string) {
  const session = useAuthSession();
  return useBillingMutation(id, ({ paymentId, reason }: ReverseBody & { paymentId: string }) =>
    unwrap(
      session.api().POST('/customers/{id}/payments/{pid}/reverse', {
        params: { path: { id, pid: paymentId } },
        body: { reason },
      }),
    ),
  );
}

const randomKey = () => crypto.randomUUID();

/**
 * S33-05d; invariant 11: returns order lines for balance. The same order and body keep their
 * Idempotency-Key, so sending again after an unknown result never adds the balance twice; any
 * other content gets a new key.
 */
export function useReturnOrder(id: string, makeKey: () => string = randomKey) {
  const session = useAuthSession();
  const intent = useRef<{ fingerprint: string; key: string } | null>(null);
  return useBillingMutation(
    id,
    ({ orderId, body }: { orderId: string; body: ReturnBody }) => {
      const fingerprint = JSON.stringify({ orderId, body });
      if (intent.current?.fingerprint !== fingerprint) {
        intent.current = { fingerprint, key: makeKey() };
      }
      return unwrap(
        session.api().POST('/customers/{id}/orders/{oid}/returns', {
          params: {
            path: { id, oid: orderId },
            header: { 'Idempotency-Key': intent.current.key },
          },
          body,
        }),
      );
    },
    [['customers', 'timeline', id], STOCK_KEY],
  );
}
