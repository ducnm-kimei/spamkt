'use client';
// S20-03c; US S19/S20, invariant 2: the two optional blocks of the create-package dialog. "Tạo đơn"
// sells the package at a price snapshot, "Thu tiền ngay" records money against that order. The
// server checks the permissions again; hiding a block is a convenience, not the guard.
import { CUSTOMER_PAYMENT_METHODS, MAX_PAYMENT_VND, MAX_UNIT_PRICE_VND } from '@spamkt/shared';
import type { CustomerPaymentMethod } from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { SelectField } from '@/components/billing/billing-dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { can, useMe } from '@/lib/auth/use-me';
import { parseVnd } from '@/lib/billing/mutations';
import type { CreatePackageInput } from '@/lib/packages/mutations';

export type PackageSaleExtra = Exclude<CreatePackageInput['sale'], null>;

/** S31-01: a custom package priced per line; a null field is not valid yet. */
export interface CustomPrice {
  discountVnd: number | null;
  totalVnd: number | null;
}

/**
 * State of both blocks. A value the user edited is kept when the reference price changes later
 * (`null` means "not edited": follow the source). With `custom` the sale price is the line total
 * minus the discount and cannot be typed here.
 */
export function usePackageSale(
  enabled: boolean,
  referencePrice: string,
  packageBranchId: string,
  custom: CustomPrice | null = null,
) {
  const me = useMe().data;
  const branches = me?.branches ?? [];
  const canOrder = enabled && me !== undefined && can(me, 'customer.order');
  const canPay = canOrder && me !== undefined && can(me, 'customer.payment');
  const [orderOn, setOrderOn] = useState(true);
  const [payOn, setPayOn] = useState(false);
  const [branchEdit, setBranchEdit] = useState<string | null>(null);
  const [priceEdit, setPriceEdit] = useState<string | null>(null);
  const [amountEdit, setAmountEdit] = useState<string | null>(null);
  const [method, setMethod] = useState<CustomerPaymentMethod>('cash');

  const active = canOrder && orderOn;
  const paying = canPay && active && payOn;
  const wanted = branchEdit ?? packageBranchId;
  const branchId = (branches.find((b) => b.id === wanted) ?? branches[0])?.id;
  const priced = active && custom !== null;
  const price = custom ? String(custom.totalVnd ?? '') : (priceEdit ?? referencePrice);
  const amount = amountEdit ?? price;

  const unitPriceVnd = parseVnd(price);
  const amountVnd = parseVnd(amount);
  const priceOk = unitPriceVnd !== null && unitPriceVnd <= MAX_UNIT_PRICE_VND;
  const amountOk = amountVnd !== null && amountVnd >= 1 && amountVnd <= MAX_PAYMENT_VND;

  /** `null`: no sale (package alone); `'invalid'`: the sale blocks are not valid. */
  const build = (): PackageSaleExtra | null | 'invalid' => {
    if (!active) return null;
    if (!branchId || !priceOk || unitPriceVnd === null) return 'invalid';
    let sale: PackageSaleExtra['sale'] = { branchId, unitPriceVnd };
    if (custom) {
      if (custom.discountVnd === null) return 'invalid';
      sale = { branchId, discountVnd: custom.discountVnd };
    }
    if (!paying) return { sale };
    if (!amountOk || amountVnd === null) return 'invalid';
    return { sale, payment: { amountVnd, method } };
  };

  return {
    canOrder,
    canPay,
    orderOn,
    setOrderOn,
    payOn,
    setPayOn,
    branches,
    branchId,
    setBranchEdit,
    priced,
    price,
    setPriceEdit,
    amount,
    setAmountEdit,
    method,
    setMethod,
    build,
  };
}

export type PackageSaleState = ReturnType<typeof usePackageSale>;

export function PackageSaleFields({
  state,
  useNow,
}: Readonly<{
  state: PackageSaleState;
  /** "Use the first session now": a UI choice, never part of the sale body. */
  useNow?: { checked: boolean; onChange: (value: boolean) => void };
}>) {
  const t = useTranslations('customers.packages.form.sale');
  const tMethod = useTranslations('customers.billing.payments.method');
  const ids = useId();
  if (!state.canOrder) return null;
  return (
    <fieldset className="flex min-w-0 flex-col gap-3 rounded-control border border-line p-3">
      <legend className="sr-only">{t('order')}</legend>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={state.orderOn}
          onChange={(e) => state.setOrderOn(e.target.checked)}
        />
        {t('order')}
      </label>
      {state.orderOn ? (
        <>
          {state.branchId ? (
            <SelectField
              label={t('branch')}
              value={state.branchId}
              onChange={(e) => state.setBranchEdit(e.target.value)}
            >
              {state.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </SelectField>
          ) : (
            <Notice tone="warning">{t('noBranch')}</Notice>
          )}
          {state.priced ? null : (
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={`${ids}-price`} className="text-sm font-medium">
                {t('price')}
              </label>
              <Input
                id={`${ids}-price`}
                inputMode="numeric"
                value={state.price}
                onChange={(e) => state.setPriceEdit(e.target.value)}
              />
            </div>
          )}
          {state.canPay ? (
            <>
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  checked={state.payOn}
                  onChange={(e) => state.setPayOn(e.target.checked)}
                />
                {t('pay')}
              </label>
              {state.payOn ? (
                <>
                  <div className="flex min-w-0 flex-col gap-1">
                    <label htmlFor={`${ids}-amount`} className="text-sm font-medium">
                      {t('amount')}
                    </label>
                    <Input
                      id={`${ids}-amount`}
                      inputMode="numeric"
                      value={state.amount}
                      onChange={(e) => state.setAmountEdit(e.target.value)}
                    />
                  </div>
                  <SelectField
                    label={t('method')}
                    value={state.method}
                    onChange={(e) => state.setMethod(e.target.value as CustomerPaymentMethod)}
                  >
                    {CUSTOMER_PAYMENT_METHODS.map((value) => (
                      <option key={value} value={value}>
                        {tMethod(value)}
                      </option>
                    ))}
                  </SelectField>
                </>
              ) : null}
            </>
          ) : null}
          {useNow ? (
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={useNow.checked}
                onChange={(e) => useNow.onChange(e.target.checked)}
              />
              {t('useNow')}
            </label>
          ) : null}
        </>
      ) : null}
    </fieldset>
  );
}
