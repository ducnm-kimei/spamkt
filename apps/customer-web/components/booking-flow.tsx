'use client';
// /dat-lich: choose the service and time, then confirm. Step 3 takes a 15-minute server hold for a
// signed-in customer and sends one request with one Idempotency-Key per hold. The draft in
// sessionStorage keeps only the choice, so it survives a login round trip but never holds a note.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { bookingErrorKind } from '../lib/booking/errors';
import { canSubmit, currentStep, draftOf, initialBooking, reduce } from '../lib/booking/state';
import { clockAnnouncement, dayStrip, holdRemainingMs, isHoldExpired } from '../lib/booking/time';
import { t } from '../lib/i18n';
import { secondsLeft } from '../lib/portal/auth-flow';
import { createHold, isUnauthenticated, submitRequest, useMe } from '../lib/portal/booking';
import { ApiError, usePublicHome } from '../lib/portal/public';
import { clearDraft, loadDraft, saveDraft } from '../lib/return-flow';
import { BookingConfirm, BookingNotice } from './booking-confirm';
import { BookingPick } from './booking-pick';
import { CustomerShell, UnavailableNotice } from './customer-shell';

const LOGIN_PATH = '/dang-nhap?tiep-tuc=/dat-lich';
const DEFAULT_RETRY_SECONDS = 5;
const SLOT_FAILURES = ['slotTaken', 'holdExpired', 'stepMismatch', 'conflict'] as const;

function Skeleton() {
  return (
    <div aria-label={t('booking.loadingSlots')} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function BookingFlowInner() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const me = useMe();
  const [state, dispatch] = useReducer(reduce, initialBooking);
  const [ready, setReady] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [announce, setAnnounce] = useState<string>('');
  const holdIdRef = useRef<string | null>(null);
  const holdKeyRef = useRef<string | null>(null);
  const holdSeqRef = useRef(0);
  const inflightRef = useRef(false);
  const stepRef = useRef<HTMLDivElement>(null);

  const step = currentStep(state);
  const signedIn = me.isSuccess;
  const meFailed = me.isError && !isUnauthenticated(me.error);
  const selectionKey = `${state.branchId}|${state.serviceId}|${state.startsAt}`;

  const fail = useCallback(
    (error: unknown) => {
      const kind = bookingErrorKind(error);
      dispatch({ type: 'failed', kind });
      if (kind === 'needLogin') {
        holdIdRef.current = null;
        router.replace(LOGIN_PATH);
        return;
      }
      if (kind === 'notFound') {
        holdIdRef.current = null;
        holdKeyRef.current = null;
      }
      if ((SLOT_FAILURES as readonly string[]).includes(kind)) {
        holdIdRef.current = null;
        holdKeyRef.current = null;
        void queryClient.invalidateQueries({ queryKey: ['portal', 'public', 'slots'] });
      }
      if (kind === 'rateLimited') {
        const seconds =
          error instanceof ApiError ? (error.retryAfterSeconds ?? DEFAULT_RETRY_SECONDS) : 0;
        const at = Date.now();
        setNow(at);
        setRetryAt(at + seconds * 1000);
      }
    },
    [queryClient, router],
  );

  const holdMutation = useMutation({ mutationFn: createHold, retry: false });
  const submitMutation = useMutation({ mutationFn: submitRequest, retry: false });
  const mutateHold = holdMutation.mutateAsync;

  // Restore the draft once, and only then let the save effect run so it cannot wipe it.
  useEffect(() => {
    const draft = loadDraft();
    if (draft !== null && (draft.branchId || draft.serviceId || draft.startsAt)) {
      // A time already past is dropped, so the customer picks again instead of landing on step 3.
      const { startsAt, ...rest } = draft;
      const past = startsAt !== undefined && Date.parse(startsAt) <= Date.now();
      dispatch({
        type: 'restore',
        draft: past || startsAt === undefined ? rest : draft,
        today: dayStrip(Date.now(), 1)[0],
      });
    }
    setReady(true);
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (state.done) return clearDraft();
    const draft = draftOf(state);
    if (draft.serviceId !== undefined || draft.startsAt !== undefined) saveDraft(draft);
    else clearDraft();
  }, [ready, state]);

  // The server hold is taken when step 3 opens for a signed-in customer, once per selection. A
  // changed selection drops the old hold key and invalidates the request in flight, so coming back
  // to an earlier choice takes a new hold and only the newest request may record its result.
  useEffect(() => {
    if (!ready) return;
    if (holdKeyRef.current !== null && holdKeyRef.current !== selectionKey) {
      holdKeyRef.current = null;
      holdIdRef.current = null;
      holdSeqRef.current += 1;
    }
    if (step !== 3 || !signedIn || state.hold !== null || state.notice !== null) return;
    if (holdKeyRef.current === selectionKey) return;
    holdKeyRef.current = selectionKey;
    holdIdRef.current = null;
    holdSeqRef.current += 1;
    const seq = holdSeqRef.current;
    const { branchId, serviceId, startsAt } = state;
    mutateHold({ branchId: branchId!, serviceId: serviceId!, startsAt: startsAt! }).then(
      (hold) => {
        if (holdSeqRef.current !== seq) return;
        holdIdRef.current = hold.holdId;
        dispatch({
          type: 'held',
          hold: { startsAt: hold.startsAt, endsAt: hold.endsAt, expiresAt: hold.expiresAt },
          key: crypto.randomUUID(),
        });
      },
      (error: unknown) => {
        if (holdSeqRef.current !== seq) return;
        fail(error);
      },
    );
  }, [ready, step, signedIn, state, selectionKey, mutateHold, fail]);

  useEffect(() => {
    if (retryAt !== null && now >= retryAt) setRetryAt(null);
  }, [retryAt, now]);

  // One tick a second while a hold or a retry wait is visible, and one at the exact expiry.
  const expiresAt = state.hold?.expiresAt ?? null;
  const ticking = expiresAt !== null || retryAt !== null;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    const left = expiresAt === null ? 0 : holdRemainingMs(expiresAt, Date.now());
    const exact = left > 0 ? setTimeout(() => setNow(Date.now()), left) : undefined;
    return () => {
      clearInterval(id);
      if (exact !== undefined) clearTimeout(exact);
    };
  }, [ticking, expiresAt]);

  // Re-enable retry exactly when Retry-After expires, not on the next shared tick.
  useEffect(() => {
    if (retryAt === null) return;
    const id = setTimeout(() => setNow(Date.now()), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(id);
  }, [retryAt]);

  const prevRemaining = useRef<number | null>(null);
  useEffect(() => {
    if (expiresAt === null) {
      prevRemaining.current = null;
      return;
    }
    const left = holdRemainingMs(expiresAt, now);
    const spoken =
      prevRemaining.current === null ? null : clockAnnouncement(prevRemaining.current, left);
    prevRemaining.current = left;
    if (spoken === 'oneMinute') setAnnounce(t('booking.clockOneMinute'));
    if (state.hold !== null && !state.done && isHoldExpired(state.hold.expiresAt, now)) {
      setAnnounce(t('booking.clockExpired'));
      holdIdRef.current = null;
      holdKeyRef.current = null;
      dispatch({ type: 'failed', kind: 'holdExpired' });
      void queryClient.invalidateQueries({ queryKey: ['portal', 'public', 'slots'] });
    }
  }, [expiresAt, now, state.hold, state.done, queryClient]);

  useEffect(() => {
    stepRef.current?.querySelector<HTMLElement>('h2')?.focus();
  }, [step]);

  const submit = () => {
    const holdId = holdIdRef.current;
    if (inflightRef.current || submitMutation.isPending) return;
    if (!canSubmit(state, Date.now()) || holdId === null || state.serviceId === null) return;
    if (state.key === null) return;
    inflightRef.current = true;
    dispatch({ type: 'dismiss' });
    submitMutation.mutate(
      { holdId, serviceId: state.serviceId, note: state.note, key: state.key },
      {
        onSuccess: () => {
          inflightRef.current = false;
          holdIdRef.current = null;
          dispatch({ type: 'submitted' });
          clearDraft();
          void queryClient.invalidateQueries({ queryKey: ['portal', 'me', 'appointments'] });
        },
        onError: (error) => {
          inflightRef.current = false;
          fail(error);
        },
      },
    );
  };

  const retryHold = () => {
    holdKeyRef.current = null;
    holdSeqRef.current += 1;
    setRetryAt(null);
    dispatch({ type: 'dismiss' });
  };

  const retrySeconds = retryAt === null ? 0 : secondsLeft(retryAt, now);
  const labels = [t('booking.steps.service'), t('booking.steps.time'), t('booking.steps.confirm')];
  const position = step === 'done' ? 3 : step;

  let body: ReactNode;
  if (step === 3 || step === 'done') {
    body =
      me.isPending && step === 3 ? (
        <Skeleton />
      ) : meFailed && step === 3 ? (
        <section className="khach-card" role="alert">
          <p>
            <strong>{t('errors.generic')}</strong>
          </p>
          <button className="khach-action" onClick={() => void me.refetch()} type="button">
            {t('errors.retry')}
          </button>
        </section>
      ) : (
        <BookingConfirm
          dispatch={dispatch}
          holdPending={holdMutation.isPending}
          now={now}
          onRetryHold={retryHold}
          onSubmit={submit}
          retrySeconds={retrySeconds}
          signedIn={signedIn}
          state={state}
          submitting={submitMutation.isPending}
        />
      );
  } else {
    body = (
      <div>
        <h2 tabIndex={-1}>{labels[step - 1]}</h2>
        {state.notice !== null && state.notice !== 'needLogin' && (
          <BookingNotice kind={state.notice} onRetry={retryHold} retrySeconds={retrySeconds} />
        )}
        <BookingPick dispatch={dispatch} state={state} />
      </div>
    );
  }

  return (
    <div ref={stepRef}>
      <ol className="khach-steps">
        {labels.map((label, index) => (
          <li aria-current={position === index + 1 ? 'step' : undefined} key={label}>
            {label}
          </li>
        ))}
      </ol>
      {body}
      <p aria-live="polite" className="khach-visually-hidden">
        {announce}
      </p>
    </div>
  );
}

export function BookingFlow() {
  const home = usePublicHome();
  let content: ReactNode;
  if (home.isPending) content = <Skeleton />;
  else if (home.isError) {
    const unavailable = home.error instanceof ApiError && home.error.status === 404;
    content = unavailable ? (
      <UnavailableNotice />
    ) : (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void home.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  } else content = <BookingFlowInner />;
  return <CustomerShell title={t('booking.title')}>{content}</CustomerShell>;
}
