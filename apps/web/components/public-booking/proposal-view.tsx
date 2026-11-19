import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { ApiError, INVALID_RESPONSE } from '@/lib/api/client';
import { confirmProposal, type BookingProposalView } from '@/lib/public-booking/api';
import { formatDate, formatTime, messageKeyFor } from '@/lib/public-booking/model';

const dateTime = (iso: string) => `${formatDate(iso)} ${formatTime(iso)}`;

export function ProposalView({
  token,
  view,
  onUnavailable,
}: Readonly<{
  token: string;
  view: BookingProposalView;
  onUnavailable: (key: 'invalidLink' | 'bookingDisabled') => void;
}>) {
  const t = useTranslations('publicBooking');
  const [pending, setPending] = useState(false);
  const [errorKey, setErrorKey] = useState<
    ReturnType<typeof messageKeyFor> | 'proposal.confirmationUncertain'
  >();
  const [confirmedAt, setConfirmedAt] = useState<string>();
  const sending = useRef(false);
  const uncertain = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const blocked = errorKey === 'slotTaken' || errorKey === 'proposal.confirmationUncertain';

  useEffect(() => {
    if (confirmedAt) heading.current?.focus();
  }, [confirmedAt]);

  async function confirm() {
    if (sending.current || blocked) return;
    sending.current = true;
    setPending(true);
    setErrorKey(undefined);
    try {
      const { startsAt } = await confirmProposal(token);
      setConfirmedAt(startsAt);
    } catch (cause) {
      const key = messageKeyFor(cause);
      if (
        !(cause instanceof ApiError) ||
        cause.status === 0 ||
        cause.code === INVALID_RESPONSE ||
        (cause.status >= 500 && cause.status < 600 && cause.code !== 'RATE_LIMIT_UNAVAILABLE')
      ) {
        uncertain.current = true;
      }
      if (key === 'invalidLink' || key === 'bookingDisabled') {
        if (uncertain.current) {
          // An earlier request may have confirmed the appointment and consumed the link.
          setErrorKey('proposal.confirmationUncertain');
        } else {
          onUnavailable(key);
        }
      } else {
        setErrorKey(key);
      }
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  return (
    <>
      <header className="grid gap-1 wrap-break-word">
        <p className="text-sm font-semibold text-brand-deep">{view.tenant.name}</p>
        <h1 className="text-2xl font-bold sm:text-3xl">{t('proposal.title')}</h1>
        <p className="text-sm text-ink-muted">
          {t('proposal.summary', { service: view.service.name, branch: view.branch.name })}
        </p>
      </header>
      {confirmedAt ? (
        <section
          role="status"
          className="grid justify-items-center gap-3 rounded-card border border-line bg-surface p-5 text-center"
        >
          <span className="grid size-12 place-items-center rounded-full bg-brand-soft text-brand-deep">
            <Check aria-hidden="true" />
          </span>
          <h2 ref={heading} tabIndex={-1} className="text-xl font-bold">
            {t('proposal.confirmed')}
          </h2>
          <time className="font-semibold tabular-nums" dateTime={confirmedAt}>
            {dateTime(confirmedAt)}
          </time>
        </section>
      ) : (
        <>
          <dl className="divide-y divide-line rounded-control border border-line bg-surface">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-4 py-3 text-sm text-ink-muted">
              <dt>{t('proposal.original')}</dt>
              <dd className="tabular-nums">
                <s>
                  <time dateTime={view.originalStartsAt}>{dateTime(view.originalStartsAt)}</time>
                </s>{' '}
                <span className="sr-only">{t('proposal.changed')}</span>
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-4 py-3">
              <dt className="text-sm font-medium">{t('proposal.proposed')}</dt>
              <dd className="text-lg text-brand-deep tabular-nums">
                <strong>
                  <time dateTime={view.proposedStartsAt}>{dateTime(view.proposedStartsAt)}</time>
                </strong>
              </dd>
            </div>
          </dl>
          <p className="text-sm font-medium">
            {t('proposal.deadline', { deadline: dateTime(view.confirmBefore) })}
          </p>
          {errorKey ? (
            <Notice tone={errorKey === 'proposal.confirmationUncertain' ? 'info' : 'danger'} live>
              {t(errorKey === 'slotTaken' ? 'proposal.slotTaken' : errorKey)}
            </Notice>
          ) : null}
          <Button disabled={pending || blocked} onClick={() => void confirm()}>
            {t(errorKey === 'network' ? 'retry' : 'proposal.confirm')}
          </Button>
          <p className="text-center text-sm text-ink-muted">{t('proposal.contact')}</p>
        </>
      )}
    </>
  );
}
