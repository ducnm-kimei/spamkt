import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import type { BookingView } from '@/lib/public-booking/api';
import { formatVnd } from '@/lib/public-booking/model';

export function ServiceStep({
  view,
  serviceId,
  onSelect,
  onNext,
}: Readonly<{
  view: BookingView;
  serviceId: string;
  onSelect: (id: string) => void;
  onNext: () => void;
}>) {
  const t = useTranslations('publicBooking');
  const radioGroup = useId();
  const hours = view.branch.openingHoursToday
    .map(({ opensAt, closesAt }) => t('hoursRange', { opensAt, closesAt }))
    .join(', ');
  return (
    <div className="grid gap-5">
      <p className="font-medium">
        {t('greeting', { name: view.customer.displayName })}
        {view.customer.phoneMasked ? ` · ${view.customer.phoneMasked}` : null}
      </p>
      <p className="text-sm text-ink-muted">{t('branch', { name: view.branch.name })}</p>
      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-2 font-semibold">{t('services')}</legend>
        {view.services.length === 0 ? (
          <p className="text-sm text-ink-muted">{t('noServices')}</p>
        ) : null}
        {view.services.map((service) => (
          <label
            key={service.id}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-control border border-line p-3 has-checked:border-brand has-checked:bg-brand-soft"
          >
            <input
              type="radio"
              className="size-4 shrink-0 accent-brand"
              name={radioGroup}
              value={service.id}
              checked={service.id === serviceId}
              onChange={() => onSelect(service.id)}
            />
            <span className="grid min-w-0 gap-1">
              <span className="font-semibold wrap-break-word">{service.name}</span>{' '}
              <span className="text-sm text-ink-muted">
                {t('duration', { minutes: service.durationMinutes })}
                {service.requiresDoctor ? t('doctor') : null}
                {service.referencePriceVnd !== undefined
                  ? t('price', { price: formatVnd(service.referencePriceVnd) })
                  : null}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <footer className="border-t border-line pt-4 text-sm text-ink-muted">
        {hours ? t('hoursToday', { hours }) : t('closedToday')}
      </footer>
      <Button className="w-full" disabled={!serviceId} onClick={onNext}>
        {t('next')}
      </Button>
    </div>
  );
}
