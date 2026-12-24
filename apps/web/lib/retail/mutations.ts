'use client';
// S25-05; invariants 2, 7, 8: order and payment writes of the retail sale screen. One
// Idempotency-Key per unchanged intent, no automatic retry, and a manual payment retry after a
// created order. The API checks permissions and writes the audit rows.
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  CUSTOMER_ORDER_ERROR_CODES,
  CUSTOMER_PACKAGE_ERROR_CODES,
  INVENTORY_ERROR_CODES,
  type CustomerPaymentMethod,
  type OrderItemInput,
} from '@spamkt/shared';
import { useCallback, useRef, useState } from 'react';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { BILLING_KEYS } from '@/lib/billing/queries';
import { STOCK_KEY } from '@/lib/inventory/stock';
import { PACKAGE_KEYS } from '@/lib/packages/queries';
import { intentFingerprint, type PackageSaleRequest } from '@/lib/retail/cart';
import { RETAIL_KEYS } from '@/lib/retail/queries';
import { shortagesFromError, type ShortageHint } from '@/lib/retail/stock';

export type RetailErrorKey =
  | 'forbidden'
  | 'notFound'
  | 'invalid'
  | 'unknown'
  | 'insufficientStock'
  | 'warehouseRequired'
  | 'warehouseUnavailable'
  | 'productUnavailable'
  | 'tooManyLots'
  | 'idempotencyReused'
  | 'serviceUnavailable'
  | 'branchUnavailable'
  | 'voucherPriceChanged'
  | 'voucherUnavailable'
  | 'voucherMixed'
  | 'generic';

/** `unknown`: the write may have happened (network failure or server error). */
export function retailErrorKey(error: unknown): RetailErrorKey {
  if (!(error instanceof ApiError) || error.status >= 500) return 'unknown';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.status === 400) return 'invalid';
  if (error.status === 409) {
    if (error.code === INVENTORY_ERROR_CODES.INSUFFICIENT_STOCK) return 'insufficientStock';
    if (error.code === INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED) return 'idempotencyReused';
    if (error.code === CUSTOMER_ORDER_ERROR_CODES.ORDER_VOUCHER_PRICE_CHANGED) {
      return 'voucherPriceChanged';
    }
    return 'generic';
  }
  if (error.status === 422) {
    switch (error.code) {
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_INSUFFICIENT_STOCK:
        return 'insufficientStock';
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_PRODUCT_UNAVAILABLE:
        return 'productUnavailable';
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_WAREHOUSE_REQUIRED:
        return 'warehouseRequired';
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_WAREHOUSE_UNAVAILABLE:
        return 'warehouseUnavailable';
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_TOO_MANY_LOTS:
        return 'tooManyLots';
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_SERVICE_UNAVAILABLE:
        return 'serviceUnavailable';
      case CUSTOMER_PACKAGE_ERROR_CODES.PACKAGE_SERVICE_UNAVAILABLE:
        return 'serviceUnavailable';
      case CUSTOMER_ORDER_ERROR_CODES.BRANCH_UNAVAILABLE:
        return 'branchUnavailable';
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_VOUCHER_UNAVAILABLE:
        return 'voucherUnavailable';
      case CUSTOMER_ORDER_ERROR_CODES.ORDER_VOUCHER_MIXED:
        return 'voucherMixed';
      default:
        return 'generic';
    }
  }
  return 'generic';
}

export type SaleInput = {
  customerId: string;
  branchId: string;
  warehouseId?: string | null;
  items: OrderItemInput[];
  pay: { method: CustomerPaymentMethod } | null;
};

type CustomerOrder = components['schemas']['CustomerOrderDto'];

export type SaleState =
  | { phase: 'idle' }
  | { phase: 'creating' }
  | { phase: 'paying'; order: CustomerOrder }
  | { phase: 'done'; order: CustomerOrder; paid: boolean }
  | { phase: 'orderFailed'; errorKey: RetailErrorKey; shortages: ShortageHint[] }
  | { phase: 'payFailed'; order: CustomerOrder; errorKey: RetailErrorKey };

type StoredIntent = { fingerprint: string; key: string; created: boolean };

const randomKey = () => crypto.randomUUID();

/** Fired, never awaited: `pending` must not wait for the catalogue and stock refetch. */
function invalidateRetail(client: QueryClient, customerId: string) {
  return Promise.all([
    client.invalidateQueries({ queryKey: BILLING_KEYS.all(customerId) }),
    client.invalidateQueries({ queryKey: ['customers', 'debtors'] }),
    client.invalidateQueries({ queryKey: RETAIL_KEYS.orders }),
    client.invalidateQueries({ queryKey: STOCK_KEY }),
  ]).then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Creates a retail order (one Idempotency-Key per unchanged intent) and optionally records its
 * payment. A synchronous in-flight ref blocks a second call before React re-renders. Payment is a
 * separate request: a failure there keeps the created order and needs an explicit retryPayment.
 */
export function useRetailSale(viewer: Pick<Me, 'permissions'>, makeKey: () => string = randomKey) {
  const session = useAuthSession();
  const client = useQueryClient();
  const inFlight = useRef(false);
  const intentRef = useRef<StoredIntent | null>(null);
  const customerIdRef = useRef<string | null>(null);
  const stateRef = useRef<SaleState>({ phase: 'idle' });
  const [state, setState] = useState<SaleState>({ phase: 'idle' });
  const [pending, setPending] = useState(false);

  const applyState = useCallback((next: SaleState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const submit = useCallback(
    async (input: SaleInput): Promise<SaleState> => {
      if (inFlight.current) return stateRef.current;
      if (!can(viewer, 'customer.order')) {
        const failed: SaleState = {
          phase: 'orderFailed',
          errorKey: 'forbidden',
          shortages: [],
        };
        applyState(failed);
        return failed;
      }

      const fingerprint = intentFingerprint({
        customerId: input.customerId,
        branchId: input.branchId,
        warehouseId: input.warehouseId,
        items: input.items,
      });
      let intent = intentRef.current;
      if (intent === null || intent.fingerprint !== fingerprint || intent.created) {
        intent = { fingerprint, key: makeKey(), created: false };
      }
      intentRef.current = intent;
      const key = intent.key;

      inFlight.current = true;
      setPending(true);
      applyState({ phase: 'creating' });
      customerIdRef.current = input.customerId;

      try {
        const body = {
          branchId: input.branchId,
          items: input.items,
          ...(input.warehouseId ? { warehouseId: input.warehouseId } : {}),
        };
        let order: CustomerOrder;
        try {
          order = await unwrap(
            session.api().POST('/customers/{id}/orders', {
              params: {
                path: { id: input.customerId },
                header: { 'Idempotency-Key': key },
              },
              body,
            }),
          );
        } catch (error) {
          const failed: SaleState = {
            phase: 'orderFailed',
            errorKey: retailErrorKey(error),
            shortages: shortagesFromError(error),
          };
          applyState(failed);
          void invalidateRetail(client, input.customerId);
          return failed;
        }

        const stored = intentRef.current;
        if (stored !== null && stored.key === key) {
          intentRef.current = { ...stored, created: true };
        }

        const method = input.pay?.method ?? null;
        if (method === null || !can(viewer, 'customer.payment') || order.totalVnd <= 0) {
          const done: SaleState = { phase: 'done', order, paid: false };
          applyState(done);
          void invalidateRetail(client, input.customerId);
          return done;
        }

        applyState({ phase: 'paying', order });
        try {
          await unwrap(
            session.api().POST('/customers/{id}/payments', {
              params: { path: { id: input.customerId } },
              body: {
                branchId: input.branchId,
                amountVnd: order.totalVnd,
                method,
                orderId: order.id,
              },
            }),
          );
          const done: SaleState = { phase: 'done', order, paid: true };
          applyState(done);
          void invalidateRetail(client, input.customerId);
          return done;
        } catch (error) {
          const failed: SaleState = {
            phase: 'payFailed',
            order,
            errorKey: retailErrorKey(error),
          };
          applyState(failed);
          void invalidateRetail(client, input.customerId);
          return failed;
        }
      } finally {
        inFlight.current = false;
        setPending(false);
      }
    },
    [applyState, client, makeKey, session, viewer],
  );

  const retryPayment = useCallback(
    async (method: CustomerPaymentMethod, confirmUnknown = false): Promise<SaleState> => {
      if (inFlight.current) return stateRef.current;
      const current = stateRef.current;
      if (current.phase !== 'payFailed') return current;
      // The payment POST has no idempotency key: after a network/5xx failure it may have been
      // recorded, so a second POST needs the cashier's explicit confirmation.
      if (current.errorKey === 'unknown' && confirmUnknown !== true) return current;
      const customerId = customerIdRef.current;
      if (customerId === null || !can(viewer, 'customer.payment')) return current;
      const order = current.order;

      inFlight.current = true;
      setPending(true);
      try {
        await unwrap(
          session.api().POST('/customers/{id}/payments', {
            params: { path: { id: customerId } },
            body: {
              branchId: order.branchId,
              amountVnd: order.totalVnd,
              method,
              orderId: order.id,
            },
          }),
        );
        const done: SaleState = { phase: 'done', order, paid: true };
        applyState(done);
        void invalidateRetail(client, customerId);
        return done;
      } catch (error) {
        const failed: SaleState = {
          phase: 'payFailed',
          order,
          errorKey: retailErrorKey(error),
        };
        applyState(failed);
        void invalidateRetail(client, customerId);
        return failed;
      } finally {
        inFlight.current = false;
        setPending(false);
      }
    },
    [applyState, client, session, viewer],
  );

  const clearError = useCallback(() => {
    if (stateRef.current.phase !== 'orderFailed') return;
    applyState({ phase: 'idle' });
  }, [applyState]);

  const reset = useCallback(() => {
    if (inFlight.current) return;
    intentRef.current = null;
    customerIdRef.current = null;
    applyState({ phase: 'idle' });
  }, [applyState]);

  return { state, pending, submit, retryPayment, clearError, reset };
}

export type PackageSaleState = Exclude<SaleState, { phase: 'paying' } | { phase: 'payFailed' }>;
type SoldPackage = components['schemas']['CustomerPackageSaleDto']['package'];

/**
 * Sells a catalogue package through the atomic package-sale endpoint (package, one-line order and
 * optional payment in one transaction). The endpoint has no Idempotency-Key, so there is no
 * automatic retry; after an `unknown` failure the cashier checks the recent orders.
 */
export function useRetailPackageSale(viewer: Pick<Me, 'permissions'>) {
  const session = useAuthSession();
  const client = useQueryClient();
  const inFlight = useRef(false);
  const stateRef = useRef<PackageSaleState>({ phase: 'idle' });
  const [state, setState] = useState<PackageSaleState>({ phase: 'idle' });
  const [pending, setPending] = useState(false);
  /** The package just sold, kept apart from the state: the receipt does not need it. */
  const [sold, setSold] = useState<SoldPackage | null>(null);

  const applyState = useCallback((next: PackageSaleState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const submit = useCallback(
    async (input: { customerId: string; body: PackageSaleRequest }): Promise<PackageSaleState> => {
      if (inFlight.current) return stateRef.current;
      const { customerId, body } = input;
      if (
        !can(viewer, 'customer.order') ||
        !can(viewer, 'customer.package') ||
        (body.payment !== null && !can(viewer, 'customer.payment'))
      ) {
        const failed: PackageSaleState = {
          phase: 'orderFailed',
          errorKey: 'forbidden',
          shortages: [],
        };
        applyState(failed);
        return failed;
      }

      inFlight.current = true;
      setPending(true);
      applyState({ phase: 'creating' });
      setSold(null);
      try {
        const result = await unwrap(
          session.api().POST('/customers/{id}/package-sales', {
            params: { path: { id: customerId } },
            body: { package: body.package, sale: body.sale, payment: body.payment },
          }),
        );
        const done: PackageSaleState = {
          phase: 'done',
          order: result.order,
          paid: result.payment !== null,
        };
        setSold(result.package);
        applyState(done);
        return done;
      } catch (error) {
        const failed: PackageSaleState = {
          phase: 'orderFailed',
          errorKey: retailErrorKey(error),
          shortages: [],
        };
        applyState(failed);
        return failed;
      } finally {
        void invalidateRetail(client, customerId);
        void client.invalidateQueries({ queryKey: PACKAGE_KEYS.all(customerId) });
        inFlight.current = false;
        setPending(false);
      }
    },
    [applyState, client, session, viewer],
  );

  const clearError = useCallback(() => {
    if (stateRef.current.phase !== 'orderFailed') return;
    applyState({ phase: 'idle' });
  }, [applyState]);

  const reset = useCallback(() => {
    if (inFlight.current) return;
    setSold(null);
    applyState({ phase: 'idle' });
  }, [applyState]);

  return { state, pending, sold, submit, clearError, reset };
}
