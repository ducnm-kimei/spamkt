'use client';
// Booking step 1-2: branch, service, day and an anonymous slot choice from the public endpoints.
// The slots are only listed, never held; a hold needs the signed-in step after this one.
import { useQuery } from '@tanstack/react-query';
import { useEffect, type Dispatch } from 'react';
import { bookingErrorKind } from '../lib/booking/errors';
import type { BookingAction, BookingState } from '../lib/booking/state';
import { dayLabel, dayStrip, vnTime } from '../lib/booking/time';
import { t } from '../lib/i18n';
import { call, portalClient, useBranch, useBranches } from '../lib/portal/public';
import { UnavailableNotice } from './customer-shell';

const DAYS = 7;

type Props = Readonly<{ state: BookingState; dispatch: Dispatch<BookingAction> }>;

function ErrorCard({ kind, onRetry }: Readonly<{ kind: string; onRetry: () => void }>) {
  return (
    <section className="khach-card" role="alert">
      <p>
        <strong>
          {t(
            kind === 'network'
              ? 'errors.network'
              : kind === 'rateLimited'
                ? 'errors.rateLimited'
                : 'errors.generic',
          )}
        </strong>
      </p>
      <button className="khach-action" onClick={onRetry} type="button">
        {t('errors.retry')}
      </button>
    </section>
  );
}

function Skeleton({ label }: Readonly<{ label: string }>) {
  return (
    <div aria-label={label} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function Slots({ state, dispatch }: Props) {
  const { branchId, serviceId, date } = state;
  const query = useQuery({
    queryKey: ['portal', 'public', 'slots', branchId, serviceId, date],
    queryFn: () =>
      call(() =>
        portalClient().GET('/portal/public/slots', {
          params: { query: { branch: branchId!, service: serviceId!, date: date! } },
        }),
      ),
    staleTime: 0,
  });
  const failure = query.isError ? bookingErrorKind(query.error) : null;
  useEffect(() => {
    if (failure === 'notFound') dispatch({ type: 'failed', kind: 'notFound' });
  }, [failure, dispatch]);

  if (query.isPending) return <Skeleton label={t('booking.loadingSlots')} />;
  if (failure === 'unavailable') return <UnavailableNotice />;
  if (failure === 'notFound') return null;
  if (failure !== null) return <ErrorCard kind={failure} onRetry={() => void query.refetch()} />;

  const slots = query.data?.slots;
  if (slots === undefined) return null;
  const strip = dayStrip(Date.now(), DAYS);
  const next = strip[strip.indexOf(date!) + 1];
  if (slots.length === 0) {
    return (
      <div>
        <p role="status">{t('booking.noSlots')}</p>
        {next !== undefined && (
          <button
            className="khach-action"
            onClick={() => dispatch({ type: 'date', date: next })}
            type="button"
          >
            {t('booking.nextDay')}
          </button>
        )}
      </div>
    );
  }
  return (
    <div aria-label={t('booking.slotsLabel')} className="khach-slots" role="radiogroup">
      {slots.map((slot) => (
        <label className="khach-slot" key={slot.startsAt}>
          <input
            checked={state.startsAt === slot.startsAt}
            name="khach-slot"
            onChange={() => dispatch({ type: 'time', startsAt: slot.startsAt })}
            type="radio"
            value={slot.startsAt}
          />
          {vnTime(slot.startsAt)}
        </label>
      ))}
    </div>
  );
}

function ServiceChoice({ state, dispatch }: Props) {
  const branchId = state.branchId!;
  const branch = useBranch(branchId);
  const services = branch.data?.services;
  const known = services?.some((s) => s.id === state.serviceId) ?? true;
  const failure = branch.isError ? bookingErrorKind(branch.error) : null;

  useEffect(() => {
    if (services && state.serviceId !== null && !known) dispatch({ type: 'service', id: null });
  }, [services, state.serviceId, known, dispatch]);
  useEffect(() => {
    if (failure === 'notFound') dispatch({ type: 'failed', kind: 'notFound' });
  }, [failure, dispatch]);
  useEffect(() => {
    if (state.serviceId !== null && known && state.date === null)
      dispatch({ type: 'date', date: dayStrip(Date.now(), 1)[0]! });
  }, [state.serviceId, known, state.date, dispatch]);

  if (branch.isPending) return <Skeleton label={t('branch.loading')} />;
  if (failure === 'unavailable') return <UnavailableNotice />;
  if (failure === 'notFound') return null;
  if (failure !== null) return <ErrorCard kind={failure} onRetry={() => void branch.refetch()} />;

  const strip = dayStrip(Date.now(), DAYS);
  return (
    <>
      <fieldset className="khach-radio">
        <legend>{t('booking.service')}</legend>
        {branch.data!.services.map((service) => (
          <label key={service.id}>
            <input
              checked={state.serviceId === service.id}
              name="khach-service"
              onChange={() => dispatch({ type: 'service', id: service.id })}
              type="radio"
              value={service.id}
            />
            {service.name}
          </label>
        ))}
      </fieldset>
      {state.serviceId !== null && known && state.date !== null && (
        <>
          <div className="khach-chips">
            {strip.map((day) => {
              const label = dayLabel(day);
              return (
                <button
                  aria-pressed={state.date === day}
                  className="khach-chip"
                  key={day}
                  onClick={() => dispatch({ type: 'date', date: day })}
                  type="button"
                >
                  {`${label.weekday} ${label.day}/${label.month}`}
                </button>
              );
            })}
          </div>
          <Slots dispatch={dispatch} state={state} />
        </>
      )}
    </>
  );
}

export function BookingPick({ state, dispatch }: Props) {
  const branches = useBranches();
  const list = branches.data?.branches;
  const only = list?.length === 1 ? list[0]!.id : null;

  useEffect(() => {
    if (only !== null && state.branchId === null) dispatch({ type: 'branch', id: only });
  }, [only, state.branchId, dispatch]);

  if (branches.isPending) return <Skeleton label={t('branch.loading')} />;
  if (branches.isError) {
    const kind = bookingErrorKind(branches.error);
    if (kind === 'unavailable') return <UnavailableNotice />;
    return <ErrorCard kind={kind} onRetry={() => void branches.refetch()} />;
  }
  if (list!.length === 0) return <p>{t('branch.empty')}</p>;

  return (
    <div>
      {list!.length > 1 && (
        <fieldset className="khach-radio">
          <legend>{t('booking.branch')}</legend>
          {list!.map((branch) => (
            <label key={branch.id}>
              <input
                checked={state.branchId === branch.id}
                name="khach-branch"
                onChange={() => dispatch({ type: 'branch', id: branch.id })}
                type="radio"
                value={branch.id}
              />
              {branch.name}
            </label>
          ))}
        </fieldset>
      )}
      {state.branchId !== null && <ServiceChoice dispatch={dispatch} state={state} />}
    </div>
  );
}
