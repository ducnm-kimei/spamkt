'use client';
// S13-02b; invariants 2, 8: create or edit one customer package of 1–5 service lines. The price is
// a reference only (no payment here). Lines are read only once a session has been used.
import type { UseMutationResult } from '@tanstack/react-query';
import { PACKAGE_ITEMS_MAX } from '@spamkt/shared';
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
import { useMe } from '@/lib/auth/use-me';
import { useServiceOptions } from '@/lib/billing/mutations';
import {
  createBody,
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
  items: { serviceId: string; sessionsIncluded: number }[];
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
        sessions: Number.isNaN(item.sessionsIncluded) ? '' : String(item.sessionsIncluded),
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
  onClose: () => void;
}>) {
  const t = useTranslations('customers.packages.form');
  const tRoot = useTranslations('customers.packages');
  const services = useServiceOptions();
  const branches = useMe().data?.branches ?? [];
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
  const templates = useCustomerPackageTemplates(!pkg);
  const [catalogId, setCatalogId] = useState<string | null>(null);
  const fromTemplate = catalogId !== null;
  const sale = usePackageSale(!pkg, price, branchId);
  const saleBody = sale.build();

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
        sessions: String(item.sessionsIncluded),
      })),
    );
  };
  const addLine = () => {
    const key = nextKey.current++;
    setLines((all) => [...all, { key, serviceId: '', sessions: '' }]);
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
      invalidText={saleBody === 'invalid' ? t('sale.invalid') : t('invalid')}
      disabled={!services.data}
      mutation={mutation}
      errorText={(e) => tRoot(`errors.${packageErrorKey(e)}`)}
      onClose={onClose}
      buildBody={() =>
        build(
          {
            title,
            branchId,
            expiresOn,
            price,
            note,
            items: lines.map(({ serviceId, sessions }) => ({ serviceId, sessions })),
            catalogPackageId: catalogId,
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
      {!pkg && templates.data !== undefined && templates.data.length > 0 ? (
        <>
          <SelectField
            label={t('template')}
            value={catalogId ?? ''}
            onChange={(e) => pickTemplate(e.target.value)}
          >
            <option value="">{t('templateNone')}</option>
            {templates.data.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.name}
              </option>
            ))}
          </SelectField>
          {fromTemplate ? <Notice tone="info">{t('fromTemplate')}</Notice> : null}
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
              disabled={locked || fromTemplate}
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
                disabled={locked}
                onChange={(e) => patch(line.key, { sessions: e.target.value })}
              />
              {!locked && !fromTemplate && lines.length > 1 ? (
                <Button
                  variant="ghost"
                  aria-label={t('removeLine', { no: index + 1 })}
                  onClick={() => setLines((all) => all.filter((l) => l.key !== line.key))}
                >
                  ×
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {!locked && !fromTemplate && lines.length < PACKAGE_ITEMS_MAX ? (
        <Button variant="outline" onClick={addLine}>
          {t('addLine')}
        </Button>
      ) : null}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${ids}-expires`} className="text-sm font-medium">
          {t('expires')}
        </label>
        <Input
          id={`${ids}-expires`}
          type="date"
          value={expiresOn}
          onChange={(e) => setExpiresOn(e.target.value)}
        />
      </div>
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
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${ids}-price`} className="text-sm font-medium">
          {t('price')}
        </label>
        <Input
          id={`${ids}-price`}
          inputMode="numeric"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
        />
      </div>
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
      <PackageSaleFields state={sale} />
    </BillingDialog>
  );
}

export function PackageFormDialog({
  customerId,
  pkg,
  initial,
  onClose,
}: Readonly<{
  customerId: string;
  pkg?: CustomerPackage;
  initial?: PackageInitial;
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
      mutation={create}
      build={(form, _locked, sale) => {
        const body = createBody(form);
        if (body === null || sale === 'invalid') return null;
        return sale === null ? { sale: null, body } : { sale, body };
      }}
      onClose={onClose}
    />
  );
}
