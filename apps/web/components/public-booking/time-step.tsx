import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { fetchSlots, holdSlot, type BookingHold, type BookingView } from '@/lib/public-booking/api';
import {
  formatTime,
  inDateRange,
  isClockTime,
  localToIso,
  messageKeyFor,
} from '@/lib/public-booking/model';

export type TimeSelection = { date: string; performer: string };

export function TimeStep({
  token,
  view,
  serviceId,
  selection,
  onChange,
  onHeld,
  onAlreadyOpen,
  onBack,
}: Readonly<{
  token: string;
  view: BookingView;
  serviceId: string;
  selection: TimeSelection;
  onChange: (value: TimeSelection) => void;
  onHeld: (value: BookingHold) => void;
  onAlreadyOpen: () => void;
  onBack: () => void;
}>) {
  const t = useTranslations('publicBooking');
  const { toast } = useToast();
  const client = useQueryClient();
  const holding = useRef(false);
  const [pending, setPending] = useState(false);
  const [time, setTime] = useState('');
  const [failure, setFailure] = useState<{ error: unknown; startsAt: string }>();
  const hintId = useId();
  const { date, performer } = selection;
  const { minDate, maxDate } = view.booking;
  const validDate = inDateRange(date, minDate, maxDate);
  const queryKey = ['public-booking', token, 'slots', serviceId, date, performer] as const;
  const slots = useQuery({
    queryKey,
    enabled: validDate,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
    queryFn: ({ signal }) =>
      fetchSlots(token, { service: serviceId, date, performer: performer || undefined }, signal),
  });
  const error = failure?.error ?? slots.error;
  const messageKey = messageKeyFor(error);
  const retryAfter = error instanceof ApiError ? error.retryAfterSeconds : null;

  async function selectSlot(startsAt: string) {
    if (holding.current || !validDate) return;
    holding.current = true;
    setPending(true);
    setFailure(undefined);
    try {
      onHeld(
        await holdSlot(token, { serviceId, startsAt, performerUserId: performer || undefined }),
      );
    } catch (cause) {
      const key = messageKeyFor(cause);
      if (key === 'alreadyOpen') {
        onAlreadyOpen();
      } else if (key === 'slotTaken') {
        toast({ kind: 'error', title: t('slotTaken') });
        await client.invalidateQueries({ queryKey, exact: true });
      } else if (key === 'startNotAllowed') {
        setFailure({ error: cause, startsAt });
        await client.invalidateQueries({ queryKey, exact: true });
      } else {
        setFailure({ error: cause, startsAt });
      }
    } finally {
      holding.current = false;
      setPending(false);
    }
  }

  function change(value: TimeSelection) {
    setFailure(undefined);
    onChange(value);
  }

  function submitTime(event: FormEvent) {
    event.preventDefault();
    if (isClockTime(time)) void selectSlot(localToIso(date, time));
  }

  return (
    <div className="grid gap-5">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          {t('performer')}
          <select
            className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
            value={performer}
            disabled={pending}
            onChange={(event) => change({ date, performer: event.target.value })}
          >
            <option value="">{t('anyPerformer')}</option>
            {view.performers.map(({ id, displayName }) => (
              <option key={id} value={id}>
                {displayName}
              </option>
            ))}
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          {t('date')}
          <Input
            type="date"
            min={minDate}
            max={maxDate}
            value={date}
            disabled={pending}
            onChange={(event) => change({ date: event.target.value, performer })}
          />
        </label>
      </div>
      {error ? (
        <Notice tone="danger" live>
          {messageKey === 'rateLimited' && retryAfter !== null
            ? t('rateLimitedSeconds', { seconds: retryAfter })
            : t(messageKey)}
          {messageKey === 'network' ? (
            <Button
              className="mt-2 block"
              variant="outline"
              disabled={pending || slots.isFetching}
              onClick={() => (failure ? void selectSlot(failure.startsAt) : void slots.refetch())}
            >
              {t('retry')}
            </Button>
          ) : null}
        </Notice>
      ) : null}
      {validDate && slots.isPending ? (
        <div role="status">
          <span className="sr-only">{t('loadingSlots')}</span>
          <Skeleton className="h-11" />
        </div>
      ) : null}
      {validDate && slots.isSuccess ? (
        <div className="grid gap-2">
          <p className="text-sm text-ink-muted">{t('onlyAvailable')}</p>
          {slots.data.exactStartAllowed ? (
            <>
              <form
                className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end"
                onSubmit={submitTime}
              >
                <label className="grid min-w-0 gap-1 text-sm font-medium">
                  {t('exactTime')}
                  <Input
                    type="time"
                    step={60}
                    required
                    value={time}
                    aria-describedby={hintId}
                    disabled={pending}
                    onChange={(event) => setTime(event.target.value)}
                  />
                </label>
                <Button type="submit" className="h-11" disabled={pending || !isClockTime(time)}>
                  {t('exactSubmit')}
                </Button>
              </form>
              <p id={hintId} className="text-sm text-ink-muted">
                {t('exactHint')}
              </p>
            </>
          ) : null}
          {slots.data.slots.length === 0 ? (
            <p role="status">{t('noSlots')}</p>
          ) : (
            <ul className="grid grid-cols-3 gap-2 min-[761px]:grid-cols-6">
              {slots.data.slots.map(({ startsAt }) => {
                const time = formatTime(startsAt);
                return (
                  <li key={startsAt}>
                    <Button
                      variant="outline"
                      className="w-full px-1 tabular-nums"
                      aria-label={time}
                      disabled={pending}
                      onClick={() => void selectSlot(startsAt)}
                    >
                      {time}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
      <Button variant="outline" className="justify-self-start" disabled={pending} onClick={onBack}>
        {t('back')}
      </Button>
    </div>
  );
}
