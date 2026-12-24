'use client';
// S20-01c; invariants 2, 8: order and payment writes of the "Đơn & thu" tab. The API checks the
// permission and writes the audit row; nothing is retried, so one click sends at most one write.
import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryKey,
  type UseMutationOptions,
} from '@tanstack/react-query';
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
  callbacks: Pick<
    UseMutationOptions<unknown, Error, TBody>,
    'onMutate' | 'onSuccess' | 'onError'
  > = {},
) {
  const client = useQueryClient();
  return useMutation({
    ...callbacks,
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

/** One return request as first sent: the server replays the stored answer of a key it knows. */
export interface PendingReturn {
  key: string;
  body: ReturnBody;
}

const PENDING_RETURNS = ['billing-pending-return'] as const;

/** The server looks the key up before any business check, so these prove nothing was saved. */
const NOT_SAVED_STATUSES = new Set([400, 404, 409, 422]);
export const provesNotSaved = (error: unknown) =>
  error instanceof ApiError && NOT_SAVED_STATUSES.has(error.status);

/**
 * S33-05d; invariant 11: returns order lines for balance. `pending` is the request whose result is
 * not known. It is stored before sending and lives in the query cache, not in the dialog: closing
 * the dialog or losing the whole tab must not lose the key, or the balance could be added twice.
 * `resetQueryCache` drops it with the session. While it exists, send exactly it again.
 */
export function useReturnOrder(id: string, orderId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  const queryKey = [...PENDING_RETURNS, orderId];
  const pending = useQuery<PendingReturn | null>({
    queryKey,
    queryFn: skipToken,
    gcTime: Infinity,
  }).data;
  // A late answer to an older request must not drop a newer one.
  const forget = (sent: PendingReturn) =>
    client.setQueryData<PendingReturn | null>(queryKey, (current) =>
      current?.key === sent.key ? null : current,
    );
  const mutation = useBillingMutation(
    id,
    ({ key, body }: PendingReturn) =>
      unwrap(
        session.api().POST('/customers/{id}/orders/{oid}/returns', {
          params: { path: { id, oid: orderId }, header: { 'Idempotency-Key': key } },
          body,
        }),
      ),
    [['customers', 'timeline', id], STOCK_KEY],
    {
      onMutate: (sent) => {
        // Without an observer an entry is otherwise collected after 5 minutes.
        client.setQueryDefaults(PENDING_RETURNS, { gcTime: Infinity });
        client.setQueryData<PendingReturn | null>(queryKey, sent);
      },
      onSuccess: (_data, sent) => {
        forget(sent);
      },
      onError: (error, sent) => {
        if (provesNotSaved(error)) forget(sent);
      },
    },
  );
  return { mutation, pending: pending ?? null };
}
