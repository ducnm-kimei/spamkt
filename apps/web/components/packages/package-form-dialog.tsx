'use client';
// S13-02b, S31-01; invariants 2, 8: create or edit one customer package: up to 5 service lines from a
// template, up to 10 for a custom one. A new custom package sold with an order is priced per line;
// otherwise the price is a reference only. Lines are read only once a session has been used, and
// lines and price of a package sold per line never change.
import type { UseMutationResult } from '@tanstack/react-query';
import { CUSTOM_PACKAGE_ITEMS_MAX, PACKAGE_ITEMS_MAX, priceCustomPackage } from '@spamkt/shared';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { BillingDialog, SelectField } from '@/components/billing/billing-dialog';
import {
  PackageSaleFields,
  usePackageSale,
  type PackageSaleExtra,
} from '@/components/customers/package-sale-fields';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { canUseAfterSale, type WalkInPreset } from '@/lib/appointments/walk-in';
import { useMe } from '@/lib/auth/use-me';
import { parseVnd, useServiceOptions } from '@/lib/billing/mutations';
import { formatVnd } from '@/lib/booking/services';
import {
  createBody,
  isPricedPackage,
  updateBody,
  type CustomerPackage,
  type PackageForm,
} from '@/lib/packages/model';
import { packageErrorKey, useCreatePackageSale, useUpdatePackage } from '@/lib/packages/mutations';
import { useCustomerPackageTemplates } from '@/lib/packages/queries';

/** Prefill for a new package (the template picker of S13-08). */
export interface PackageInitial {
  title: string;
  referencePriceVnd: number | null;
  items: { serviceId: string; sessionsIncluded: number | null }[];
}

type Line = PackageForm['items'][number] & { key: number };

function startForm(pkg?: CustomerPackage, initial?: PackageInitial) {
  const items = pkg?.items ?? initial?.items ?? [];
  const price = pkg ? pkg.referencePriceVnd : (initial?.referencePriceVnd ?? null);
  return {
    title: pkg?.title ?? initial?.title ?? '',
    branchId: pkg?.branchId ?? '',
    expiresOn: pkg?.expiresOn ?? '',
    price: price === null ? '' : String(price),
    note: pkg?.internalNote ?? '',
    lines: (items.length > 0 ? items : [{ serviceId: '', sessionsIncluded: NaN }]).map(
      (item, key): Line => ({
        key,
        serviceId: item.serviceId,
        sessions:
          item.sessionsIncluded === null || Number.isNaN(item.sessionsIncluded)
            ? ''
            : String(item.sessionsIncluded),
        price: '',
      }),
    ),
  };
}

const AREA_CLASS =
  'w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

function PackageDialog<TBody>({
  pkg,
  initial,
  mutation,
  build,
  onFirstUse,
  onClose,
}: Readonly<{
  pkg?: CustomerPackage;
  initial?: PackageInitial;
  mutation: UseMutationResult<unknown, Error, TBody>;
  /** `sale`: null for no order, `'invalid'` when the order blocks are not valid. */
  build: (
    form: PackageForm,
    locked: boolean,
    sale: PackageSaleExtra | null | 'invalid',
  ) => TBody | null;
  /** A new package only: open the walk-in dialog on what was just sold. */
  onFirstUse?: (preset: WalkInPreset) => void;
  onClose: () => void;
}>) {
  const t = useTranslations('customers.packages.form');
  const tRoot = useTranslations('customers.packages');
  const services = useServiceOptions();
  const me = useMe().data;
  const branches = me?.branches ?? [];
  const [useNow, setUseNow] = useState(false);
  const ids = useId();
  const start = useRef(startForm(pkg, initial)).current;
  const nextKey = useRef(start.lines.length);
  const [title, setTitle] = useState(start.title);
  const [branchId, setBranchId] = useState(start.branchId);
  const [expiresOn, setExpiresOn] = useState(start.expiresOn);
  const [price, setPrice] = useState(start.price);
  const [note, setNote] = useState(start.note);
  const [lines, setLines] = useState<Line[]>(start.lines);
  const locked = (pkg?.usedSessions ?? 0) > 0;
  const soldPerLine = pkg !== undefined && isPricedPackage(pkg);
  // The server refuses a change of expiry or lines on an expired package.
  const expired = pkg?.status === 'expired';
  const linesLocked = locked || soldPerLine || expired;
  const [discount, setDiscount] = useState('');
  const templates = useCustomerPackageTemplates(!pkg);
  const [catalogId, setCatalogId] = useState<string | null>(null);
  const fromTemplate = catalogId !== null;
  const template = templates.data?.find((x) => x.id === catalogId);
  const [kind, setKind] = useState<'sessions' | 'time'>(() =>
    initial?.items.some((item) => item.sessionsIncluded === null) ? 'time' : 'sessions',
  );
  const [validDays, setValidDays] = useState('');
  // S31-03: a time package (edited, prefilled or picked) has no session counts to type.
  const unlimited = pkg
    ? pkg.kind === 'time'
    : fromTemplate
      ? template?.kind === 'time'
      : kind === 'time';
  const discountVnd = discount.trim() === '' ? 0 : parseVnd(discount);
  const linePrices = lines.map((line) => parseVnd(line.price ?? ''));
  const totalVnd =
    discountVnd !== null && linePrices.every((value): value is number => value !== null)
      ? (priceCustomPackage(linePrices, discountVnd)?.totalVnd ?? null)
      : null;
  const sale = usePackageSale(
    !pkg,
    price,
    branchId,
    !pkg && !fromTemplate ? { discountVnd, totalVnd } : null,
  );
  const saleBody = sale.build();
  const saleBranchId = sale.branchId;
  const offerUseNow =
    onFirstUse !== undefined &&
    me !== undefined &&
    saleBranchId !== undefined &&
    canUseAfterSale(me, saleBranchId, branchId);
  const onSaved = (data: unknown) => {
    // Only a sale: a package without an order has nothing to "use after selling".
    if (!offerUseNow || !useNow || saleBody === null || saleBody === 'invalid') return;
    const sold = (data as { package: CustomerPackage }).package;
    onFirstUse({ branchId: saleBranchId, itemIds: sold.items.map((item) => item.id) });
  };
  // A new package from no template takes more lines; an edited one keeps the cap it was made with.
  const maxLines = (pkg ? pkg.items.length > PACKAGE_ITEMS_MAX : !fromTemplate)
    ? CUSTOM_PACKAGE_ITEMS_MAX
    : PACKAGE_ITEMS_MAX;

  const patch = (key: number, change: Partial<Line>) =>
    setLines((all) => all.map((line) => (line.key === key ? { ...line, ...change } : line)));
  const pickTemplate = (id: string) => {
    const tpl = id === '' ? undefined : templates.data?.find((x) => x.id === id);
    if (!tpl) {
      setCatalogId(null);
      return;
    }
    setCatalogId(tpl.id);
    setTitle(tpl.name);
    setPrice(tpl.referencePriceVnd === null ? '' : String(tpl.referencePriceVnd));
    setLines(
      tpl.items.map((item) => ({
        key: nextKey.current++,
        serviceId: item.serviceId,
        sessions: item.sessionsIncluded === null ? '' : String(item.sessionsIncluded),
        price: '',
      })),
    );
  };
  const addLine = () => {
    const key = nextKey.current++;
    setLines((all) => [...all, { key, serviceId: '', sessions: '', price: '' }]);
  };
  const branchOptions =
    pkg?.branchId && !branches.some((b) => b.id === pkg.branchId)
      ? [...branches, { id: pkg.branchId, name: pkg.branchName ?? pkg.branchId }]
      : branches;
  const serviceOptions = (current: string) => {
    const list = services.data ?? [];
    if (!current || list.some((s) => s.id === current)) return list;
    const own = pkg?.items.find((i) => i.serviceId === current);
    return own ? [...list, { id: current, name: own.serviceName, priceVnd: null }] : list;
  };

  return (
    <BillingDialog
      title={pkg ? t('titleEdit') : t('titleCreate')}
      submitLabel={pkg ? t('submitEdit') : t('submitCreate')}
      savedTitle={pkg ? t('savedEdit') : t('savedCreate')}
      invalidText={
        saleBody === 'invalid' && !(sale.priced && totalVnd === null)
          ? t('sale.invalid')
          : t('invalid')
      }
      disabled={!services.data}
      mutation={mutation}
      errorText={(e) => tRoot(`errors.${packageErrorKey(e)}`)}
      onClose={onClose}
      onSaved={onSaved}
      buildBody={() =>
        build(
          {
            title,
            branchId,
            // A new time package gets its expiry from the server (validity after the sale).
            expiresOn: unlimited && !pkg ? '' : expiresOn,
            price,
            note,
            items: lines.map(({ serviceId, sessions, price }) => ({ serviceId, sessions, price })),
            catalogPackageId: catalogId,
            unlimited,
            validDays: !pkg && !fromTemplate && kind === 'time' ? validDays : undefined,
          },
          locked,
          saleBody,
        )
      }
    >
      <Notice tone="info">{t('noPayment')}</Notice>
      {services.isError ? (
        <Notice tone="danger" live>
          {t('catalogError')}
        </Notice>
      ) : null}
      {locked ? <Notice tone="warning">{t('lockedHint')}</Notice> : null}
      {soldPerLine ? <Notice tone="warning">{t('pricedHint')}</Notice> : null}
      {!pkg ? (
        <>
          <SelectField
            label={t('template')}
            value={catalogId ?? ''}
            onChange={(e) => pickTemplate(e.target.value)}
          >
            <option value="">{t('templateNone')}</option>
            {(templates.data ?? []).map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.name}
              </option>
            ))}
          </SelectField>
          {fromTemplate ? <Notice tone="info">{t('fromTemplate')}</Notice> : null}
          <SelectField
            label={t('kind')}
            value={unlimited ? 'time' : 'sessions'}
            disabled={fromTemplate}
            onChange={(e) => setKind(e.target.value === 'time' ? 'time' : 'sessions')}
          >
            <option value="sessions">{t('kindSessions')}</option>
            <option value="time">{t('kindTime')}</option>
          </SelectField>
        </>
      ) : null}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${ids}-title`} className="text-sm font-medium">
          {t('name')}
        </label>
        <Input
          id={`${ids}-title`}
          value={title}
          maxLength={120}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <ul className="flex flex-col gap-3">
        {lines.map((line, index) => (
          <li key={line.key} className="flex flex-col gap-2 border-b border-line pb-3">
            <SelectField
              label={t('service', { no: index + 1 })}
              value={line.serviceId}
              disabled={linesLocked || fromTemplate}
              onChange={(e) => patch(line.key, { serviceId: e.target.value })}
            >
              <option value="">{t('pickService')}</option>
              {serviceOptions(line.serviceId).map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name}
                </option>
              ))}
            </SelectField>
            <label htmlFor={`${ids}-n-${line.key}`} className="-mb-1 text-sm font-medium">
              {t('sessions', { no: index + 1 })}
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={`${ids}-n-${line.key}`}
                inputMode="numeric"
                value={line.sessions}
                disabled={linesLocked || unlimited}
                onChange={(e) => patch(line.key, { sessions: e.target.value })}
              />
              {!linesLocked && !fromTemplate && lines.length > 1 ? (
                <Button
                  variant="ghost"
                  aria-label={t('removeLine', { no: index + 1 })}
                  onClick={() => setLines((all) => all.filter((l) => l.key !== line.key))}
                >
                  ×
                </Button>
              ) : null}
            </div>
            {sale.priced ? (
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor={`${ids}-p-${line.key}`} className="text-sm font-medium">
                  {t('linePrice', { no: index + 1 })}
                </label>
                <Input
                  id={`${ids}-p-${line.key}`}
                  inputMode="numeric"
                  value={line.price ?? ''}
                  onChange={(e) => patch(line.key, { price: e.target.value })}
                />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {!linesLocked && !fromTemplate && lines.length < maxLines ? (
        <Button variant="outline" onClick={addLine}>
          {t('addLine')}
        </Button>
      ) : null}
      {sale.priced ? (
        <>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${ids}-discount`} className="text-sm font-medium">
              {t('discount')}
            </label>
            <Input
              id={`${ids}-discount`}
              inputMode="numeric"
              value={discount}
              onChange={(e) => setDiscount(e.target.value)}
            />
          </div>
          <p aria-live="polite" className="text-sm font-medium">
            {t('total', { amount: totalVnd === null ? '—' : formatVnd(totalVnd) })}
          </p>
        </>
      ) : null}
      {!pkg && unlimited ? (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${ids}-days`} className="text-sm font-medium">
            {t('validDays')}
          </label>
          <Input
            id={`${ids}-days`}
            inputMode="numeric"
            value={fromTemplate ? String(template?.validDays ?? '') : validDays}
            disabled={fromTemplate}
            onChange={(e) => setValidDays(e.target.value)}
          />
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${ids}-expires`} className="text-sm font-medium">
            {t('expires')}
          </label>
          <Input
            id={`${ids}-expires`}
            type="date"
            value={expiresOn}
            disabled={unlimited || expired}
            onChange={(e) => setExpiresOn(e.target.value)}
          />
        </div>
      )}
      <SelectField
        label={t('branch')}
        value={branchId}
        onChange={(e) => setBranchId(e.target.value)}
      >
        <option value="">{t('allBranches')}</option>
        {branchOptions.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </SelectField>
      {sale.priced ? null : (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${ids}-price`} className="text-sm font-medium">
            {t('price')}
          </label>
          <Input
            id={`${ids}-price`}
            inputMode="numeric"
            value={price}
            disabled={soldPerLine}
            onChange={(e) => setPrice(e.target.value)}
          />
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${ids}-note`} className="text-sm font-medium">
          {t('note')}
        </label>
        <textarea
          id={`${ids}-note`}
          value={note}
          rows={3}
          maxLength={500}
          onChange={(e) => setNote(e.target.value)}
          className={AREA_CLASS}
        />
      </div>
      <PackageSaleFields
        state={sale}
        useNow={offerUseNow ? { checked: useNow, onChange: setUseNow } : undefined}
      />
    </BillingDialog>
  );
}

export function PackageFormDialog({
  customerId,
  pkg,
  initial,
  onFirstUse,
  onClose,
}: Readonly<{
  customerId: string;
  pkg?: CustomerPackage;
  initial?: PackageInitial;
  onFirstUse?: (preset: WalkInPreset) => void;
  onClose: () => void;
}>) {
  const create = useCreatePackageSale(customerId);
  const update = useUpdatePackage(customerId);
  if (pkg) {
    return (
      <PackageDialog
        pkg={pkg}
        mutation={update}
        build={(form, locked) => {
          const body = updateBody(pkg, form, locked);
          return body ? { packageId: pkg.id, body } : null;
        }}
        onClose={onClose}
      />
    );
  }
  return (
    <PackageDialog
      initial={initial}
      onFirstUse={onFirstUse}
      mutation={create}
      build={(form, _locked, sale) => {
        if (sale === 'invalid') return null;
        const body = createBody(form, sale !== null && 'discountVnd' in sale.sale);
        if (body === null) return null;
        return sale === null ? { sale: null, body } : { sale, body };
      }}
      onClose={onClose}
    />
  );
}
