'use client';
// S31-02; invariants 2, 7: compose a custom package at the counter. The draft is controlled so it
// survives tab switches; pricing and validation reuse the create dialog's rules, and the server
// re-checks everything.
import { CUSTOM_PACKAGE_ITEMS_MAX, priceCustomPackage } from '@spamkt/shared';
import { useId, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import { SelectField } from '@/components/billing/billing-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { parseVnd, useServiceOptions } from '@/lib/billing/mutations';
import { formatVnd } from '@/lib/booking/services';
import { createBody } from '@/lib/packages/model';
import type { CustomPackageLine } from '@/lib/retail/cart';

type DraftLine = { key: number; serviceId: string; sessions: string; price: string };

export type CustomDraft = {
  open: boolean;
  title: string;
  lines: DraftLine[];
  discount: string;
  expiresOn: string;
  kind: 'sessions' | 'time';
  validDays: string;
};

export const EMPTY_CUSTOM_DRAFT: CustomDraft = {
  open: false,
  title: '',
  lines: [{ key: 0, serviceId: '', sessions: '', price: '' }],
  discount: '',
  expiresOn: '',
  kind: 'sessions',
  validDays: '',
};

export type CustomPackagePayload = Pick<CustomPackageLine, 'name' | 'itemsSummary'> &
  CustomPackageLine['custom'];

/** The priced body of a draft; `totalVnd` and `body` are null while they cannot be computed. */
function evaluate(draft: CustomDraft) {
  const discountVnd = draft.discount.trim() === '' ? 0 : parseVnd(draft.discount);
  const prices = draft.lines.map((line) => parseVnd(line.price));
  const totalVnd =
    discountVnd !== null && prices.every((value): value is number => value !== null)
      ? (priceCustomPackage(prices, discountVnd)?.totalVnd ?? null)
      : null;
  const time = draft.kind === 'time';
  const body = createBody(
    {
      title: draft.title,
      branchId: '',
      expiresOn: time ? '' : draft.expiresOn,
      unlimited: time,
      validDays: time ? draft.validDays : undefined,
      price: '',
      note: '',
      items: draft.lines.map(({ serviceId, sessions, price }) => ({ serviceId, sessions, price })),
    },
    true,
  );
  return { discountVnd, totalVnd, body };
}

interface Props {
  draft: CustomDraft;
  onDraft: (draft: CustomDraft) => void;
  inCart: CustomPackageLine | null;
  onSubmit: (payload: CustomPackagePayload) => void;
}

export function CustomPackageForm({ draft, onDraft, inCart, onSubmit }: Readonly<Props>) {
  const t = useTranslations('retail.custom');
  const regionId = useId();
  let stale = false;
  if (inCart !== null) {
    const { body, discountVnd, totalVnd } = evaluate(draft);
    stale =
      body === null ||
      totalVnd === null ||
      discountVnd !== inCart.custom.discountVnd ||
      JSON.stringify(body) !== JSON.stringify(inCart.custom.body);
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Button
        variant="outline"
        className="min-h-11 w-fit"
        aria-expanded={draft.open}
        aria-controls={regionId}
        onClick={() => onDraft({ ...draft, open: !draft.open })}
      >
        {t('toggle')}
      </Button>
      {stale ? (
        <Notice tone="warning" live>
          {t('stale')}
        </Notice>
      ) : null}
      <div id={regionId} hidden={!draft.open}>
        {draft.open ? (
          <Fields draft={draft} onDraft={onDraft} inCart={inCart} onSubmit={onSubmit} />
        ) : null}
      </div>
    </div>
  );
}

function Fields({ draft, onDraft, inCart, onSubmit }: Readonly<Props>) {
  const t = useTranslations('retail.custom');
  const ids = useId();
  const services = useServiceOptions();
  // The draft that failed to submit: any later edit makes a new object and clears the message.
  const [rejected, setRejected] = useState<CustomDraft | null>(null);

  if (services.isError) {
    const forbidden = services.error instanceof ApiError && services.error.status === 403;
    return (
      <Notice tone="danger" live>
        <div className="flex flex-col gap-2">
          <span>{t(forbidden ? 'servicesForbidden' : 'servicesError')}</span>
          <Button variant="outline" className="min-h-11" onClick={() => void services.refetch()}>
            {t('retry')}
          </Button>
        </div>
      </Notice>
    );
  }
  if (services.data === undefined) {
    return <Skeleton role="status" aria-label={t('loading')} className="h-14 w-full" />;
  }

  const options = services.data;
  const { discountVnd, totalVnd, body } = evaluate(draft);
  const patch = (key: number, change: Partial<DraftLine>) =>
    onDraft({
      ...draft,
      lines: draft.lines.map((line) => (line.key === key ? { ...line, ...change } : line)),
    });
  const addLine = () => {
    const key = Math.max(...draft.lines.map((line) => line.key)) + 1;
    onDraft({ ...draft, lines: [...draft.lines, { key, serviceId: '', sessions: '', price: '' }] });
  };

  const submit = () => {
    const names = body?.items?.map((item) => {
      const service = options.find((option) => option.id.toLowerCase() === item.serviceId);
      if (!service) return null;
      return item.sessionsIncluded === null
        ? t('unlimited', { service: service.name })
        : `${service.name} × ${item.sessionsIncluded}`;
    });
    if (
      !body?.title ||
      !names ||
      names.includes(null) ||
      discountVnd === null ||
      totalVnd === null
    ) {
      setRejected(draft);
      return;
    }
    setRejected(null);
    onSubmit({ name: body.title, itemsSummary: names.join(', '), body, discountVnd, totalVnd });
  };

  const field = (id: string, label: string, props: ComponentProps<typeof Input>) => (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={`${ids}-${id}`} className="text-sm font-medium">
        {label}
      </label>
      <Input id={`${ids}-${id}`} className="min-h-11" {...props} />
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-control border border-line bg-surface-raised p-3">
      {field('title', t('name'), {
        value: draft.title,
        maxLength: 120,
        onChange: (e) => onDraft({ ...draft, title: e.target.value }),
      })}
      <SelectField
        label={t('kind')}
        value={draft.kind}
        onChange={(e) =>
          onDraft({ ...draft, kind: e.target.value === 'time' ? 'time' : 'sessions' })
        }
      >
        <option value="sessions">{t('kindSessions')}</option>
        <option value="time">{t('kindTime')}</option>
      </SelectField>
      <ul className="flex flex-col gap-3">
        {draft.lines.map((line, index) => (
          <li key={line.key} className="flex flex-col gap-2 border-b border-line pb-3">
            <SelectField
              label={t('service', { no: index + 1 })}
              value={line.serviceId}
              onChange={(e) => patch(line.key, { serviceId: e.target.value })}
            >
              <option value="">{t('pickService')}</option>
              {options.map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name}
                </option>
              ))}
            </SelectField>
            <div className="grid gap-2 sm:grid-cols-2">
              {field(`n-${line.key}`, t('sessions', { no: index + 1 }), {
                inputMode: 'numeric',
                value: draft.kind === 'time' ? '' : line.sessions,
                disabled: draft.kind === 'time',
                onChange: (e) => patch(line.key, { sessions: e.target.value }),
              })}
              {field(`p-${line.key}`, t('linePrice', { no: index + 1 }), {
                inputMode: 'numeric',
                value: line.price,
                onChange: (e) => patch(line.key, { price: e.target.value }),
              })}
            </div>
            {draft.lines.length > 1 ? (
              <Button
                variant="ghost"
                className="min-h-11 w-fit"
                aria-label={t('removeLine', { no: index + 1 })}
                onClick={() =>
                  onDraft({ ...draft, lines: draft.lines.filter((l) => l.key !== line.key) })
                }
              >
                ×
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {draft.lines.length < CUSTOM_PACKAGE_ITEMS_MAX ? (
        <Button variant="outline" className="min-h-11" onClick={addLine}>
          {t('addLine')}
        </Button>
      ) : null}
      {field('discount', t('discount'), {
        inputMode: 'numeric',
        value: draft.discount,
        onChange: (e) => onDraft({ ...draft, discount: e.target.value }),
      })}
      {draft.kind === 'time'
        ? field('days', t('validDays'), {
            inputMode: 'numeric',
            value: draft.validDays,
            onChange: (e) => onDraft({ ...draft, validDays: e.target.value }),
          })
        : field('expires', t('expires'), {
            type: 'date',
            value: draft.expiresOn,
            onChange: (e) => onDraft({ ...draft, expiresOn: e.target.value }),
          })}
      <p aria-live="polite" className="text-sm font-medium">
        {t('total', { amount: totalVnd === null ? '—' : formatVnd(totalVnd) })}
      </p>
      <Button className="min-h-11" onClick={submit}>
        {t(inCart ? 'update' : 'add')}
      </Button>
      {rejected === draft ? (
        <p role="alert" className="text-sm text-danger">
          {t('invalid')}
        </p>
      ) : null}
    </div>
  );
}
