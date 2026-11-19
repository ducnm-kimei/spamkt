import { PUBLIC_BOOKING_ERROR_CODES } from '@spamkt/shared';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import {
  submitRequest,
  type BookingHold,
  type BookingReceipt,
  type BookingView,
} from '@/lib/public-booking/api';
import {
  formatCountdown,
  formatDate,
  formatTime,
  messageKeyFor,
  remainingSeconds,
} from '@/lib/public-booking/model';

export function ConfirmStep({
  token,
  view,
  service,
  hold,
  performer,
  onBack,
  onSubmitted,
  onAlreadyOpen,
}: Readonly<{
  token: string;
  view: BookingView;
  service: BookingView['services'][number];
  hold: BookingHold;
  performer: string;
  onBack: () => void;
  onSubmitted: (receipt: BookingReceipt) => void;
  onAlreadyOpen: () => void;
}>) {
  const t = useTranslations('publicBooking');
  const { startsAt, expiresAt, skewMs } = hold;
  const { version, text } = view.consent;
  const [seconds, setSeconds] = useState(() => remainingSeconds(expiresAt, Date.now(), skewMs));
  const [fields, setFields] = useState({ contactName: '', contactPhone: '', note: '' });
  const [agreed, setAgreed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const sending = useRef(false);
  const key = useRef<string | null>(null);
  const phoneId = useId();
  const phone = useRef<HTMLInputElement>(null);
  const messageKey = messageKeyFor(error);
  const expired = seconds === 0 || messageKey === 'holdExpired';
  const invalidPhone = messageKey === 'invalidPhone';
  const consentChanged = messageKey === 'consentChanged';
  const slotTaken = messageKey === 'slotTaken';
  const linkUnavailable = messageKey === 'invalidLink' || messageKey === 'bookingDisabled';
  const ready =
    agreed &&
    version !== null &&
    !expired &&
    !pending &&
    !consentChanged &&
    !invalidPhone &&
    !slotTaken &&
    !linkUnavailable;
  const retryAfter = error instanceof ApiError ? error.retryAfterSeconds : null;
  const performerName = view.performers.find(({ id }) => id === performer)?.displayName;

  useEffect(() => {
    if (expired) return;
    const timer = setInterval(
      () => setSeconds(remainingSeconds(expiresAt, Date.now(), skewMs)),
      1000,
    );
    return () => clearInterval(timer);
  }, [expiresAt, skewMs, expired]);

  useEffect(() => {
    if (invalidPhone) phone.current?.focus();
  }, [invalidPhone]);

  function edit(field: keyof typeof fields, value: string) {
    setFields({ ...fields, [field]: value });
    key.current = null;
    if (field === 'contactPhone' && invalidPhone) setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || version === null || sending.current) return;
    const remaining = remainingSeconds(expiresAt, Date.now(), skewMs);
    if (remaining === 0) {
      setSeconds(0);
      return;
    }
    const requestKey = (key.current ??= crypto.randomUUID());
    sending.current = true;
    setPending(true);
    setError(null);
    try {
      onSubmitted(
        await submitRequest(
          token,
          {
            serviceId: service.id,
            consent: true,
            consentTextVersion: version,
            contactName: fields.contactName.trim() || undefined,
            contactPhone: fields.contactPhone.trim() || undefined,
            note: fields.note.trim() || undefined,
          },
          requestKey,
        ),
      );
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        cause.code === PUBLIC_BOOKING_ERROR_CODES.BOOKING_ALREADY_OPEN
      ) {
        onAlreadyOpen();
      } else {
        setError(cause);
      }
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  return (
    <form className="grid gap-5" onSubmit={(event) => void submit(event)}>
      <div className="grid gap-1 rounded-control border border-line bg-surface p-4">
        <p className="font-semibold">
          {t('holdSummary', {
            service: service.name,
            date: formatDate(startsAt),
            time: formatTime(startsAt),
          })}
        </p>
        <p className="text-sm text-ink-muted">
          {t('branchPerformer', {
            branch: view.branch.name,
            performer: performerName ?? t('anyPerformer'),
          })}
        </p>
      </div>
      <p
        role="timer"
        aria-live="off"
        className="rounded-control bg-brand-soft px-4 py-3 text-sm font-semibold text-brand-deep tabular-nums"
      >
        {t('timer', { countdown: formatCountdown(expired ? 0 : seconds) })}
      </p>
      {expired ? (
        <p role="status" className="text-sm font-medium text-danger">
          {t('holdExpired')}
        </p>
      ) : null}
      {version === null ? (
        <Notice tone="danger" live>
          {t('bookingDisabled')}
        </Notice>
      ) : null}
      <fieldset disabled={pending} className="grid min-w-0 gap-3">
        <legend className="mb-2 font-semibold">{t('contact')}</legend>
        <label className="grid gap-1 text-sm font-medium">
          {t('name')}
          <Input
            autoComplete="name"
            maxLength={200}
            value={fields.contactName}
            onChange={(event) => edit('contactName', event.target.value)}
          />
        </label>
        <div className="grid gap-1">
          <label className="grid gap-1 text-sm font-medium">
            {t('phone')}
            <Input
              ref={phone}
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              value={fields.contactPhone}
              aria-invalid={invalidPhone || undefined}
              aria-describedby={invalidPhone ? phoneId : undefined}
              onChange={(event) => edit('contactPhone', event.target.value)}
            />
          </label>
          {invalidPhone ? (
            <p id={phoneId} role="alert" className="text-sm text-danger">
              {t('invalidPhone')}
            </p>
          ) : null}
        </div>
        <label className="grid gap-1 text-sm font-medium">
          {t('note')}
          <textarea
            className="min-h-20 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
            maxLength={500}
            value={fields.note}
            onChange={(event) => edit('note', event.target.value)}
          />
        </label>
      </fieldset>
      <label className="flex min-h-11 items-start gap-3 rounded-control border border-line p-3 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-brand"
          required
          checked={agreed}
          disabled={pending || version === null}
          onChange={(event) => {
            key.current = null;
            setAgreed(event.target.checked);
          }}
        />
        <span>{text}</span>
      </label>
      {error && !invalidPhone && messageKey !== 'holdExpired' ? (
        <Notice tone="danger" live>
          {messageKey === 'rateLimited' && retryAfter !== null
            ? t('rateLimitedSeconds', { seconds: retryAfter })
            : t(messageKey)}
          {consentChanged ? (
            <Button
              className="mt-2 block"
              variant="outline"
              onClick={() => window.location.reload()}
            >
              {t('reload')}
            </Button>
          ) : null}
          {messageKey === 'network' ? (
            <Button className="mt-2 block" variant="outline" type="submit" disabled={!ready}>
              {t('retry')}
            </Button>
          ) : null}
        </Notice>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={pending} onClick={onBack}>
          {t(slotTaken ? 'chooseAnotherTime' : 'back')}
        </Button>
        <Button className="grow" type="submit" disabled={!ready}>
          {t('submit')}
        </Button>
      </div>
    </form>
  );
}
