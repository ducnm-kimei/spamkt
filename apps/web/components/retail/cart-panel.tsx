'use client';
// S25-05; Q-91: retail cart panel. Stock locks are client-side hints; the API decides.
import { TriangleAlert, X } from 'lucide-react';
import Link from 'next/link';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { formatVnd } from '@/lib/booking/services';
import {
  cartTotal,
  lineIssue,
  lineTotal,
  removeLine,
  setPriceText,
  setQuantity,
  type Cart,
  type CartLine,
} from '@/lib/retail/cart';
import { useOtherStock } from '@/lib/retail/queries';
import { stockState, type ShortageHint } from '@/lib/retail/stock';
import { cn } from '@/lib/utils';
import { useVoucherTerms } from './voucher-list';

const MIN_QTY = 1;
const MAX_QTY = 999;
const DIGITS_RE = /^\d+$/;

export function lockedKeysOf(
  cart: Cart,
  sellableOf: (productId: string) => number | null,
  shortages: readonly ShortageHint[],
): Set<string> {
  const keys = new Set<string>();
  for (const line of cart) {
    if (line.kind !== 'product') continue;
    const short = stockState(line.quantity, sellableOf(line.productId)) === 'locked';
    const hinted = shortages.some((hint) => hint.productId === line.productId);
    if (short || hinted) keys.add(line.key);
  }
  return keys;
}

type OtherStockLine = { warehouseId: string; name: string; sellable: number };

function byNameThenId(a: OtherStockLine, b: OtherStockLine): number {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  if (a.warehouseId < b.warehouseId) return -1;
  if (a.warehouseId > b.warehouseId) return 1;
  return 0;
}

export function CartPanel({
  cart,
  onChange,
  sellableOf,
  shortages,
  defaultWarehouseId,
  canManageTransfer,
  onAnnounce,
}: Readonly<{
  cart: Cart;
  onChange: (next: Cart) => void;
  sellableOf: (productId: string) => number | null;
  shortages: readonly ShortageHint[];
  defaultWarehouseId: string | null;
  canManageTransfer: boolean;
  onAnnounce: (text: string) => void;
}>) {
  const t = useTranslations('retail.cart');
  const headingId = useId();
  const lockedKeys = lockedKeysOf(cart, sellableOf, shortages);
  const total = cartTotal(cart);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <h2 id={headingId} className="text-base font-semibold text-ink">
        {t('title')}
      </h2>
      {cart.length === 0 ? (
        <EmptyState as="h3" title={t('empty')} description="" />
      ) : (
        <>
          <ul className="flex flex-col gap-3">
            {cart.map((line) => (
              <CartRow
                key={line.key}
                line={line}
                cart={cart}
                locked={lockedKeys.has(line.key)}
                onChange={onChange}
                sellableOf={sellableOf}
                shortages={shortages}
                defaultWarehouseId={defaultWarehouseId}
                canManageTransfer={canManageTransfer}
                onAnnounce={onAnnounce}
              />
            ))}
          </ul>
          {total !== null ? (
            <div className="flex items-center justify-between border-t border-line pt-3 text-base font-semibold text-ink">
              <span>{t('total')}</span>
              <span>{formatVnd(total)}</span>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function CartRow({
  line,
  cart,
  locked,
  onChange,
  sellableOf,
  shortages,
  defaultWarehouseId,
  canManageTransfer,
  onAnnounce,
}: Readonly<{
  line: CartLine;
  cart: Cart;
  locked: boolean;
  onChange: (next: Cart) => void;
  sellableOf: (productId: string) => number | null;
  shortages: readonly ShortageHint[];
  defaultWarehouseId: string | null;
  canManageTransfer: boolean;
  onAnnounce: (text: string) => void;
}>) {
  const t = useTranslations('retail.cart');
  const announce = useTranslations('retail.announce');
  const voucherTerms = useVoucherTerms();
  const qtyId = useId();
  const priceId = useId();
  const priceErrorId = useId();
  const lockId = useId();
  const [qtyText, setQtyText] = useState<string | null>(null);

  const issue = lineIssue(line);
  const custom = line.kind === 'package' ? line.custom : undefined;
  const isProduct = line.kind === 'product';
  const productId = isProduct ? line.productId : null;
  const hint = isProduct ? shortages.find((item) => item.productId === line.productId) : undefined;
  const otherStock = useOtherStock({
    productId,
    defaultWarehouseId,
    enabled: locked && hint === undefined,
  });
  const available = hint?.available ?? (productId !== null ? sellableOf(productId) : null) ?? 0;
  const others: OtherStockLine[] =
    hint !== undefined
      ? hint.others
          .filter((other) => other.available > 0)
          .map((other) => ({
            warehouseId: other.warehouseId,
            name: other.name,
            sellable: other.available,
          }))
          .sort(byNameThenId)
      : [...otherStock.others].sort(byNameThenId);

  const name = line.name;

  const commitQuantity = (next: number) => {
    const nextCart = setQuantity(cart, line.key, next);
    if (nextCart === cart) return;
    onChange(nextCart);
    onAnnounce(announce('qty', { name, count: next }));
  };

  const stepQuantity = (delta: number) => {
    setQtyText(null);
    if (line.kind !== 'product') return;
    const clamped = Math.min(MAX_QTY, Math.max(MIN_QTY, line.quantity + delta));
    commitQuantity(clamped);
  };

  const changeQtyText = (text: string) => {
    setQtyText(text);
    const trimmed = text.trim();
    if (!DIGITS_RE.test(trimmed)) return;
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < MIN_QTY || parsed > MAX_QTY) return;
    commitQuantity(parsed);
  };

  const changePrice = (text: string) => {
    const nextCart = setPriceText(cart, line.key, text);
    if (nextCart === cart) return;
    onChange(nextCart);
    const nextTotal = cartTotal(nextCart);
    if (nextTotal !== null) onAnnounce(announce('total', { amount: formatVnd(nextTotal) }));
  };

  const remove = () => {
    const nextCart = removeLine(cart, line.key);
    if (nextCart === cart) return;
    onChange(nextCart);
    onAnnounce(announce('removed', { name }));
  };

  return (
    <li
      className={cn(
        'flex flex-col gap-2 rounded-control border border-line bg-surface-raised p-3',
        locked && 'border-warning bg-warning-soft',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="font-medium text-ink">{line.name}</span>
          {line.kind === 'product' ? (
            <span className="text-sm text-ink-muted">{line.code}</span>
          ) : null}
          {line.kind === 'package' ? (
            <span className="text-sm text-ink-muted">{line.itemsSummary}</span>
          ) : null}
          {line.kind === 'voucher' ? (
            <span className="text-sm text-ink-muted">
              {voucherTerms(line.faceValueVnd, line.validDays)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-ink">{formatVnd(lineTotal(line))}</span>
          <Button
            variant="ghost"
            size="icon"
            className="min-h-11 min-w-11"
            aria-label={t('remove', { name })}
            onClick={remove}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
      {line.kind !== 'voucher' ? (
        <div className="flex flex-wrap items-center gap-2">
          {line.kind === 'product' ? (
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon"
                className="min-h-11 min-w-11"
                aria-label={t('qtyDec', { name })}
                disabled={line.quantity <= MIN_QTY}
                onClick={() => stepQuantity(-1)}
              >
                <span aria-hidden="true">-</span>
              </Button>
              <label htmlFor={qtyId} className="sr-only">
                {t('qtyOf', { name })}
              </label>
              <Input
                id={qtyId}
                type="number"
                inputMode="numeric"
                min={MIN_QTY}
                max={MAX_QTY}
                className="min-h-11 min-w-11 w-16 text-center"
                aria-invalid={locked ? true : undefined}
                aria-describedby={locked ? lockId : undefined}
                value={qtyText ?? String(line.quantity)}
                onChange={(event) => changeQtyText(event.target.value)}
                onBlur={() => setQtyText(null)}
              />
              <Button
                variant="outline"
                size="icon"
                className="min-h-11 min-w-11"
                aria-label={t('qtyInc', { name })}
                disabled={line.quantity >= MAX_QTY}
                onClick={() => stepQuantity(1)}
              >
                <span aria-hidden="true">+</span>
              </Button>
            </div>
          ) : null}
          {custom ? (
            <div className="flex min-w-24 flex-1 flex-col gap-1 text-sm">
              <span className="font-medium text-ink">{formatVnd(custom.totalVnd)}</span>
              {custom.discountVnd > 0 ? (
                <span className="text-ink-muted">
                  {t('discountOf', { amount: formatVnd(custom.discountVnd) })}
                </span>
              ) : null}
            </div>
          ) : (
            <div className="flex min-w-24 flex-1 flex-col gap-1">
              <label htmlFor={priceId} className="sr-only">
                {t('priceOf', { name })}
              </label>
              <Input
                id={priceId}
                inputMode="numeric"
                className="min-h-11 min-w-11"
                aria-invalid={issue !== null}
                aria-describedby={issue !== null ? priceErrorId : undefined}
                value={line.priceText}
                onChange={(event) => changePrice(event.target.value)}
              />
              {issue !== null ? (
                <p id={priceErrorId} className="text-sm text-danger">
                  {issue === 'lineTotalTooHigh' ? t('lineTooHigh') : t('priceInvalid')}
                </p>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
      {locked ? (
        <div className="flex flex-col gap-1 text-sm">
          <p id={lockId} className="flex items-center gap-2 font-medium text-warning">
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
            <span>{t('locked', { available })}</span>
          </p>
          {others.length > 0 ? (
            <ul className="flex flex-col gap-1 text-ink-muted">
              {others.map((other) => (
                <li key={other.warehouseId}>
                  {t('otherStock', { name: other.name, count: other.sellable })}
                </li>
              ))}
            </ul>
          ) : null}
          {canManageTransfer ? (
            <Link
              href="/kho/phieu"
              className="inline-flex min-h-11 min-w-11 w-fit items-center text-sm font-semibold text-brand underline-offset-4 hover:underline"
            >
              {t('transfer')}
            </Link>
          ) : (
            <span className="text-ink-muted">{t('askTransfer')}</span>
          )}
        </div>
      ) : null}
    </li>
  );
}
