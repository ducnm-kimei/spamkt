'use client';

import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import {
  fetchView,
  type BookingHold,
  type BookingReceipt,
  type BookingView,
} from '@/lib/public-booking/api';
import { formatDate, formatTime, messageKeyFor } from '@/lib/public-booking/model';
import { ConfirmStep } from './confirm-step';
import { ProposalView } from './proposal-view';
import { ServiceStep } from './service-step';
import { TimeStep, type TimeSelection } from './time-step';

const stepLabels = ['serviceStep', 'timeStep', 'confirmStep'] as const;

export function PublicBookingPage({ token }: Readonly<{ token: string }>) {
  const t = useTranslations('publicBooking');
  const [proposalError, setProposalError] = useState<'invalidLink' | 'bookingDisabled'>();
  const view = useQuery({
    queryKey: ['public-booking', token, 'view'],
    queryFn: () => fetchView(token),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
  });
  const errorKey = proposalError ?? messageKeyFor(view.error);
  const retryAfter = view.error instanceof ApiError ? view.error.retryAfterSeconds : null;

  return (
    <main className="min-h-dvh bg-surface px-4 py-6 text-ink sm:py-12">
      <div className="mx-auto max-w-[560px] overflow-hidden rounded-card border border-line bg-surface-raised shadow-toast">
        <div aria-hidden="true" className="h-1 bg-brand" />
        <div className="grid gap-5 p-5 sm:p-8">
          <p className="w-fit rounded-full bg-brand-soft px-3 py-1 text-xs font-bold tracking-wider text-brand-deep">
            {t('badge')}
          </p>
          {view.isPending || view.isFetching ? (
            <div role="status" className="grid gap-4">
              <span className="sr-only">{t('loading')}</span>
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-24" />
            </div>
          ) : proposalError || view.error ? (
            <>
              <h1 className="text-2xl font-bold">{t('title')}</h1>
              <Notice tone="danger" live>
                {errorKey === 'rateLimited' && retryAfter !== null
                  ? t('rateLimitedSeconds', { seconds: retryAfter })
                  : t(errorKey)}
                {errorKey === 'network' ? (
                  <Button
                    className="mt-2 block"
                    variant="outline"
                    onClick={() => void view.refetch()}
                  >
                    {t('retry')}
                  </Button>
                ) : null}
              </Notice>
            </>
          ) : view.data?.kind === 'booking' ? (
            <BookingFlow token={token} view={view.data} />
          ) : view.data?.kind === 'proposal' ? (
            <ProposalView token={token} view={view.data} onUnavailable={setProposalError} />
          ) : null}
        </div>
      </div>
    </main>
  );
}

function BookingFlow({ token, view }: Readonly<{ token: string; view: BookingView }>) {
  const t = useTranslations('publicBooking');
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [serviceId, setServiceId] = useState('');
  const [selection, setSelection] = useState<TimeSelection>({
    date: view.booking.minDate,
    performer: '',
  });
  const [hold, setHold] = useState<BookingHold>();
  const [receipt, setReceipt] = useState<BookingReceipt | 'alreadyOpen'>();
  const heading = useRef<HTMLHeadingElement>(null);
  const thanks = useRef<HTMLHeadingElement>(null);
  const service = view.services.find(({ id }) => id === serviceId);
  const onAlreadyOpen = () => setReceipt('alreadyOpen');
  useEffect(() => {
    (receipt ? thanks : heading).current?.focus();
  }, [step, receipt]);

  return (
    <>
      <header className="flex min-w-0 items-center gap-3">
        {view.tenant.logoUrl ? (
          <img
            src={view.tenant.logoUrl}
            alt=""
            width={48}
            height={48}
            referrerPolicy="no-referrer"
            className="size-12 shrink-0 rounded-control object-contain"
          />
        ) : null}
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-bold wrap-break-word sm:text-3xl">
          {view.tenant.name}
        </h1>
      </header>
      {receipt ? (
        <section className="grid justify-items-center gap-3 rounded-card border border-line bg-surface p-5 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-brand-soft text-brand-deep">
            <Check aria-hidden="true" />
          </span>
          <h2 ref={thanks} tabIndex={-1} className="text-xl font-bold">
            {t(receipt === 'alreadyOpen' ? 'alreadyOpen' : 'thanks')}
          </h2>
          {receipt === 'alreadyOpen' ? null : (
            <>
              <p className="font-semibold">
                {t('receiptSummary', {
                  service: receipt.serviceName,
                  date: formatDate(receipt.startsAt),
                  time: formatTime(receipt.startsAt),
                })}
              </p>
              <p className="text-sm text-ink-muted">{view.branch.name}</p>
              <p className="rounded-full bg-brand-soft px-3 py-1 text-sm font-semibold text-brand-deep">
                {t('pending')}
              </p>
              <p className="text-sm text-ink-muted">{t('followUp')}</p>
            </>
          )}
        </section>
      ) : (
        <>
          <ol className="grid grid-cols-3 gap-2">
            {stepLabels.map((label, index) => (
              <li
                key={label}
                aria-current={step === index ? 'step' : undefined}
                className="border-t-2 border-line pt-2 text-sm font-medium text-ink-muted aria-[current=step]:border-brand aria-[current=step]:font-bold aria-[current=step]:text-brand-deep"
              >
                {t(label)}
              </li>
            ))}
          </ol>
          {step === 0 ? (
            <ServiceStep
              view={view}
              serviceId={serviceId}
              onSelect={setServiceId}
              onNext={() => setStep(1)}
            />
          ) : null}
          {step === 1 && service ? (
            <TimeStep
              token={token}
              view={view}
              serviceId={service.id}
              selection={selection}
              onChange={setSelection}
              onBack={() => setStep(0)}
              onAlreadyOpen={onAlreadyOpen}
              onHeld={(nextHold) => {
                setHold(nextHold);
                setStep(2);
              }}
            />
          ) : null}
          {step === 2 && service && hold ? (
            <ConfirmStep
              token={token}
              view={view}
              service={service}
              hold={hold}
              performer={selection.performer}
              onBack={() => {
                setHold(undefined);
                setStep(1);
              }}
              onSubmitted={setReceipt}
              onAlreadyOpen={onAlreadyOpen}
            />
          ) : null}
        </>
      )}
    </>
  );
}
