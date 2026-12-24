'use client';
// S25-05g; invariants 2, 7: the retail sale flow. Customer + items + cart + checkout compose the
// committed pieces; the order and payment writes go through the existing APIs (the server checks
// permissions and stock). The payment control exists only with customer.payment.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs } from '@/components/ui/tabs';
import { can, type Me } from '@/lib/auth/use-me';
import { orderNo } from '@/lib/billing/model';
import { formatVnd } from '@/lib/booking/services';
import { manageCoversBranch } from '@/lib/inventory/access';
import { useInventoryAvailability } from '@/lib/inventory/availability';
import {
  EMPTY_CART,
  addCustomPackage,
  addPackage,
  addProduct,
  addService,
  addVoucher,
  cartTotal,
  hasPackage,
  hasVoucher,
  refreshVouchers,
  toOrderItems,
  toPackageSaleBody,
  type Cart,
  type CustomPackageLine,
} from '@/lib/retail/cart';
import { useRetailPackageSale, useRetailSale, type SaleState } from '@/lib/retail/mutations';
import { useRetailCatalog } from '@/lib/retail/queries';
import { saleBlockReason } from '@/lib/retail/sale-view';
import type { ShortageHint } from '@/lib/retail/stock';
import { cn } from '@/lib/utils';
import { useVoucherOptions } from '@/lib/vouchers/queries';
import { canUseAfterSale } from '@/lib/appointments/walk-in';
import { CartPanel, lockedKeysOf } from './cart-panel';
import { CheckoutBar, type PaymentMethod } from './checkout-bar';
import { CustomPackageForm, EMPTY_CUSTOM_DRAFT } from './custom-package-form';
import { CustomerPicker, type PickedCustomer } from './customer-picker';
import { FirstUse } from './first-use';
import { PackageBrowser } from './package-list';
import { ProductBrowser } from './product-grid';
import { Receipt } from './receipt';
import { ServiceBrowser } from './service-list';
import { VoucherBrowser } from './voucher-list';

type CatalogTab = 'products' | 'services' | 'packages' | 'vouchers';
type SellableOf = (productId: string) => number | null;
const NO_STOCK: SellableOf = () => null;
const NO_SHORTAGES: readonly ShortageHint[] = [];

export function SalePanel({
  me,
  branchId,
  onShowRecent,
  active = true,
}: Readonly<{ me: Me; branchId: string; onShowRecent?: () => void; active?: boolean }>) {
  const t = useTranslations('retail');
  const availability = useInventoryAvailability(me);

  if (availability === 'pending') {
    return <Skeleton role="status" aria-label={t('catalog.loading')} className="h-14 w-full" />;
  }
  if (availability === 'enabled') {
    return <WithStock me={me} branchId={branchId} onShowRecent={onShowRecent} active={active} />;
  }

  let noticeText: string;
  switch (availability) {
    case 'disabled':
      noticeText = t('sale.inventoryOff');
      break;
    case 'error':
      noticeText = t('sale.inventoryError');
      break;
    default:
      noticeText = t('sale.noInventory');
  }
  return (
    <div className="flex flex-col gap-4">
      <Notice tone="info">{noticeText}</Notice>
      <SaleBody
        me={me}
        branchId={branchId}
        onShowRecent={onShowRecent}
        active={active}
        productsEnabled={false}
        sellableOf={NO_STOCK}
        defaultWarehouseId={null}
      />
    </div>
  );
}

function WithStock({
  me,
  branchId,
  onShowRecent,
  active,
}: Readonly<{ me: Me; branchId: string; onShowRecent?: () => void; active: boolean }>) {
  const catalog = useRetailCatalog({ branchId, q: '' });
  return (
    <SaleBody
      me={me}
      branchId={branchId}
      onShowRecent={onShowRecent}
      active={active}
      productsEnabled
      sellableOf={catalog.sellableOf}
      defaultWarehouseId={catalog.defaultWarehouse?.id ?? null}
    />
  );
}

function SaleBody({
  me,
  branchId,
  onShowRecent,
  active,
  productsEnabled,
  sellableOf,
  defaultWarehouseId,
}: Readonly<{
  me: Me;
  branchId: string;
  onShowRecent?: () => void;
  active: boolean;
  productsEnabled: boolean;
  sellableOf: SellableOf;
  defaultWarehouseId: string | null;
}>) {
  const t = useTranslations('retail');
  const asideId = useId();
  const productPanelId = useId();
  const servicePanelId = useId();
  const packagePanelId = useId();
  const voucherPanelId = useId();
  const customerRef = useRef<HTMLInputElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const cartToggleRef = useRef<HTMLButtonElement | null>(null);
  const [customer, setCustomer] = useState<PickedCustomer | null>(null);
  const [cart, setCart] = useState<Cart>(EMPTY_CART);
  const [tab, setTab] = useState<CatalogTab>(productsEnabled ? 'products' : 'services');
  // Kept here: the package tab unmounts when the cashier switches tabs.
  const [customDraft, setCustomDraft] = useState(EMPTY_CUSTOM_DRAFT);
  const [method, setMethod] = useState<PaymentMethod>('cash');
  const [announce, setAnnounce] = useState('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [mode, setMode] = useState<'order' | 'package'>('order');
  const [useNow, setUseNow] = useState(false);
  const sale = useRetailSale(me);
  const packageSale = useRetailPackageSale(me);
  const { clearError: clearOrderError } = sale;
  const { clearError: clearPackageError } = packageSale;
  const state: SaleState = mode === 'package' ? packageSale.state : sale.state;
  const pending = sale.pending || packageSale.pending;

  const canPay = can(me, 'customer.payment');
  const canPackage = can(me, 'customer.package') && can(me, 'customer.order');
  const canManageTransfer = manageCoversBranch(me, branchId);
  const canVoucher = can(me, 'customer.order');
  let activeTab: CatalogTab = 'services';
  if (tab === 'packages' && canPackage) activeTab = 'packages';
  else if (tab === 'vouchers' && canVoucher) activeTab = 'vouchers';
  else if (tab === 'products' && productsEnabled) activeTab = 'products';

  const { refetch: refetchVouchers } = useVoucherOptions(
    canVoucher && (activeTab === 'vouchers' || hasVoucher(cart)),
  );
  // The catalogue moved under the cart: take its current values and keep the error on screen
  // (setCart, not changeCart). A failed refetch keeps the cart as it is.
  const vouchersStale =
    state.phase === 'orderFailed' &&
    (state.errorKey === 'voucherPriceChanged' || state.errorKey === 'voucherUnavailable');
  useEffect(() => {
    if (!vouchersStale) return;
    void refetchVouchers().then(({ data, isError }) => {
      if (isError || !data) return;
      setCart((current) => refreshVouchers(current, data));
    });
  }, [vouchersStale, refetchVouchers]);

  const clearError = useCallback(() => {
    clearOrderError();
    clearPackageError();
  }, [clearOrderError, clearPackageError]);
  const changeCart = useCallback(
    (next: Cart) => {
      clearError();
      setCart(next);
    },
    [clearError],
  );
  const changeCustomer = (next: PickedCustomer | null) => {
    clearError();
    setCustomer(next);
  };

  const shortages = state.phase === 'orderFailed' ? state.shortages : NO_SHORTAGES;
  const lockedKeys = useMemo(
    () => lockedKeysOf(cart, sellableOf, shortages),
    [cart, sellableOf, shortages],
  );
  const blockReason = saleBlockReason({ hasCustomer: customer !== null, cart, lockedKeys });
  const total = cartTotal(cart);

  const createdNo =
    state.phase === 'done' || state.phase === 'payFailed' ? orderNo(state.order.id) : null;
  useEffect(() => {
    if (createdNo !== null) setAnnounce(t('announce.created', { no: createdNo }));
  }, [createdNo, t]);

  // Escape closes the mobile cart sheet and returns focus to its toggle.
  useEffect(() => {
    if (!sheetOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setSheetOpen(false);
      cartToggleRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [sheetOpen]);

  useEffect(() => {
    if (focusTick > 0) customerRef.current?.focus();
  }, [focusTick]);

  const submit = (pay: boolean) => {
    if (customer === null || blockReason !== null) return;
    if (hasPackage(cart)) {
      const body = toPackageSaleBody(cart, branchId, pay && canPay ? { method } : null);
      if (body === null) return;
      setMode('package');
      void packageSale.submit({ customerId: customer.id, body });
      return;
    }
    const items = toOrderItems(cart);
    if (items === null) return;
    setMode('order');
    void sale.submit({
      customerId: customer.id,
      branchId,
      items,
      pay: pay && canPay ? { method } : null,
    });
  };

  const again = () => {
    sale.reset();
    packageSale.reset();
    setMode('order');
    setCart(EMPTY_CART);
    setCustomDraft(EMPTY_CUSTOM_DRAFT);
    setCustomer(null);
    setSheetOpen(false);
    setUseNow(false);
    setTab(productsEnabled ? 'products' : 'services');
    setFocusTick((n) => n + 1);
  };

  const live = (
    <div role="status" aria-live="polite" className="sr-only">
      {announce}
    </div>
  );

  if (state.phase === 'done' || state.phase === 'payFailed') {
    return (
      <div className="flex flex-col gap-4">
        {live}
        <Receipt
          state={state}
          method={method}
          canPay={canPay}
          customerId={customer?.id ?? ''}
          pending={pending}
          onRetryPay={(m, confirmed) => void sale.retryPayment(m, confirmed)}
          onAgain={again}
        />
        {/* After the receipt, so the dialog takes the focus last. */}
        {useNow &&
        mode === 'package' &&
        packageSale.sold &&
        customer &&
        canUseAfterSale(me, branchId, packageSale.sold.branchId) ? (
          <FirstUse
            me={me}
            active={active}
            customer={{ id: customer.id, name: customer.name }}
            preset={{ branchId, itemIds: packageSale.sold.items.map((item) => item.id) }}
          />
        ) : null}
      </div>
    );
  }

  const customLine =
    cart.find((line): line is CustomPackageLine => line.kind === 'package' && !!line.custom) ??
    null;

  const tabItems = [
    ...(productsEnabled
      ? [{ value: 'products', label: t('catalog.products'), panelId: productPanelId }]
      : []),
    { value: 'services', label: t('catalog.services'), panelId: servicePanelId },
    ...(canPackage
      ? [{ value: 'packages', label: t('catalog.packages'), panelId: packagePanelId }]
      : []),
    ...(canVoucher
      ? [{ value: 'vouchers', label: t('catalog.vouchers'), panelId: voucherPanelId }]
      : []),
  ];

  return (
    <div className="flex flex-col gap-4 pb-[calc(5rem_+_var(--app-bottom-offset))] lg:pb-0">
      {live}
      {state.phase === 'orderFailed' ? (
        <Notice tone="danger" live>
          <div className="flex flex-col gap-2">
            <span>{t(`error.${state.errorKey}`)}</span>
            {state.errorKey === 'unknown' && onShowRecent ? (
              <Button variant="outline" className="min-h-11 w-fit" onClick={onShowRecent}>
                {t('error.showRecent')}
              </Button>
            ) : null}
          </div>
        </Notice>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <CustomerPicker
            value={customer}
            onChange={changeCustomer}
            canQuickAdd={can(me, 'customer.edit')}
            inputRef={customerRef}
          />
          <Tabs
            label={t('catalog.tabs')}
            items={tabItems}
            value={activeTab}
            onChange={(value) => {
              if (value === 'products' || value === 'packages' || value === 'vouchers') {
                setTab(value);
              } else setTab('services');
            }}
          />
          {activeTab === 'products' ? (
            <div role="tabpanel" id={productPanelId}>
              <ProductBrowser
                branchId={branchId}
                inputRef={searchRef}
                onAdd={(product) => {
                  if (hasPackage(cart)) {
                    setAnnounce(t('announce.packageOnly'));
                    return;
                  }
                  if (hasVoucher(cart)) {
                    setAnnounce(t('announce.voucherOnly'));
                    return;
                  }
                  changeCart(addProduct(cart, product));
                  setAnnounce(t('announce.added', { name: product.name }));
                }}
              />
            </div>
          ) : null}
          {activeTab === 'services' ? (
            <div role="tabpanel" id={servicePanelId}>
              <ServiceBrowser
                inputRef={searchRef}
                onAdd={(service) => {
                  if (hasPackage(cart)) {
                    setAnnounce(t('announce.packageOnly'));
                    return;
                  }
                  if (hasVoucher(cart)) {
                    setAnnounce(t('announce.voucherOnly'));
                    return;
                  }
                  const result = addService(cart, service);
                  changeCart(result.cart);
                  setAnnounce(
                    t(result.added ? 'announce.added' : 'announce.already', {
                      name: service.name,
                    }),
                  );
                }}
              />
            </div>
          ) : null}
          {activeTab === 'packages' ? (
            <div role="tabpanel" id={packagePanelId}>
              <PackageBrowser
                inputRef={searchRef}
                custom={
                  <CustomPackageForm
                    draft={customDraft}
                    onDraft={setCustomDraft}
                    inCart={customLine}
                    onSubmit={(payload) => {
                      if (hasVoucher(cart)) {
                        setAnnounce(t('announce.voucherOnly'));
                        return;
                      }
                      const result = addCustomPackage(cart, payload);
                      if (result.blocked) {
                        setAnnounce(t('announce.itemsBlockPackage'));
                        return;
                      }
                      changeCart(result.cart);
                      setAnnounce(t('announce.added', { name: payload.name }));
                    }}
                  />
                }
                onAdd={(template) => {
                  if (hasVoucher(cart)) {
                    setAnnounce(t('announce.voucherOnly'));
                    return;
                  }
                  const result = addPackage(cart, template);
                  if (result.blocked) {
                    setAnnounce(t('announce.itemsBlockPackage'));
                    return;
                  }
                  changeCart(result.cart);
                  if (customLine !== null && result.added) {
                    setAnnounce(t('announce.customReplaced'));
                    return;
                  }
                  setAnnounce(
                    t(result.added ? 'announce.added' : 'announce.already', {
                      name: template.name,
                    }),
                  );
                }}
              />
            </div>
          ) : null}
          {activeTab === 'vouchers' ? (
            <div role="tabpanel" id={voucherPanelId}>
              <VoucherBrowser
                inputRef={searchRef}
                onAdd={(option) => {
                  const result = addVoucher(cart, option);
                  if (result.blocked) {
                    setAnnounce(t('announce.itemsBlockVoucher'));
                    return;
                  }
                  if (!result.added) {
                    setAnnounce(t('checkout.blocked.tooMany'));
                    return;
                  }
                  changeCart(result.cart);
                  setAnnounce(t('announce.added', { name: option.name }));
                }}
              />
            </div>
          ) : null}
        </div>
        <aside
          id={asideId}
          className={cn(
            'flex-col gap-4 lg:sticky lg:top-4 lg:flex lg:self-start',
            sheetOpen
              ? 'fixed inset-x-0 bottom-[var(--app-bottom-offset)] z-40 flex max-h-[calc(85dvh_-_var(--app-bottom-offset))] overflow-y-auto border-t border-line pb-20 bg-surface px-4 pt-4 shadow-lg lg:static lg:max-h-none lg:border-0 lg:p-0 lg:shadow-none'
              : 'hidden',
          )}
        >
          <CartPanel
            cart={cart}
            onChange={changeCart}
            sellableOf={sellableOf}
            shortages={shortages}
            defaultWarehouseId={defaultWarehouseId}
            canManageTransfer={canManageTransfer}
            onAnnounce={setAnnounce}
          />
          {hasPackage(cart) && canUseAfterSale(me, branchId, null) ? (
            <label className="inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                className="size-4 accent-brand"
                checked={useNow}
                disabled={pending}
                onChange={(event) => setUseNow(event.target.checked)}
              />
              {t('firstUse.option')}
            </label>
          ) : null}
          <CheckoutBar
            total={total}
            count={cart.length}
            canPay={canPay}
            method={method}
            onMethod={setMethod}
            blockReason={blockReason}
            pending={pending}
            onSubmit={submit}
          />
        </aside>
      </div>
      <div className="fixed inset-x-0 bottom-[var(--app-bottom-offset)] z-50 flex items-center justify-between gap-3 border-t border-line bg-surface px-4 py-2 lg:hidden">
        <span className="flex flex-col text-sm">
          <span className="text-ink-muted">{t('cart.count', { count: cart.length })}</span>
          <span className="font-semibold text-ink">{total === null ? '—' : formatVnd(total)}</span>
          {blockReason !== null && !sheetOpen ? (
            <span className="text-xs text-ink-muted">{t(`checkout.blocked.${blockReason}`)}</span>
          ) : null}
        </span>
        <Button
          ref={cartToggleRef}
          className="min-h-11 min-w-11"
          aria-expanded={sheetOpen}
          aria-controls={asideId}
          onClick={() => setSheetOpen((open) => !open)}
        >
          {t('cart.viewCart')}
        </Button>
      </div>
    </div>
  );
}
