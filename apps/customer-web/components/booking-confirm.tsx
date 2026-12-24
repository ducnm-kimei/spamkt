'use client';
// Booking step 3: the summary, the note, the hold clock and the one submit. The hold itself is
// taken by the flow; this part only shows it and reports clicks.
import Link from 'next/link';
import type { Dispatch } from 'react';
import { bookingNoticeKey, type BookingErrorKind } from '../lib/booking/errors';
import { canSubmit, NOTE_MAX, type BookingAction, type BookingState } from '../lib/booking/state';
import { dayLabel, formatClock, holdRemainingMs, vnDate, vnTime } from '../lib/booking/time';
import { t } from '../lib/i18n';
import { useBranch, useBranches } from '../lib/portal/public';
import { UnavailableNotice } from './customer-shell';

const RETRYABLE: readonly BookingErrorKind[] = ['network', 'server', 'rateLimited'];

type NoticeProps = Readonly<{
  kind: BookingErrorKind;
  retrySeconds: number;
  onRetry: () => void;
}>;

/** The failure of the last step as an alert; only a network, server or rate-limit failure retries. */
export function BookingNotice({ kind, retrySeconds, onRetry }: NoticeProps) {
  if (kind === 'unavailable') return <UnavailableNotice />;
  const key = bookingNoticeKey(kind);
  if (key === null) return null;
  const text =
    kind === 'rateLimited'
      ? t('booking.notice.rateLimited', { seconds: retrySeconds })
      : t(key as 'booking.notice.slotTaken');
  return (
    <section className="khach-card" role="alert">
      <p>
        <strong>{text}</strong>
      </p>
      {kind === 'tooManyPending' && (
        <Link className="khach-action" href="/lich-hen">
          {t('booking.viewAppointments')}
        </Link>
      )}
      {RETRYABLE.includes(kind) && (
        <button
          className="khach-action"
          disabled={retrySeconds > 0}
          onClick={onRetry}
          type="button"
        >
          {t('booking.retry')}
        </button>
      )}
    </section>
  );
}

type Props = Readonly<{
  state: BookingState;
  dispatch: Dispatch<BookingAction>;
  now: number;
  signedIn: boolean;
  holdPending: boolean;
  submitting: boolean;
  retrySeconds: number;
  onSubmit: () => void;
  onRetryHold: () => void;
}>;

function Summary({ state }: Readonly<{ state: BookingState }>) {
  const branches = useBranches();
  const branch = useBranch(state.branchId ?? '');
  const branchName = branches.data?.branches.find((b) => b.id === state.branchId)?.name;
  const serviceName = branch.data?.services.find((s) => s.id === state.serviceId)?.name;
  const label = state.startsAt === null ? null : dayLabel(vnDate(state.startsAt));
  return (
    <dl aria-label={t('booking.summary')} className="khach-card">
      <div>
        <dt>{t('booking.branch')}</dt>
        <dd>{branchName ?? ''}</dd>
      </div>
      <div>
        <dt>{t('booking.service')}</dt>
        <dd>{serviceName ?? ''}</dd>
      </div>
      <div>
        <dt>{t('booking.steps.time')}</dt>
        <dd>
          {state.startsAt !== null && label !== null
            ? `${vnTime(state.startsAt)} · ${label.weekday} ${label.day}/${label.month}`
            : ''}
        </dd>
      </div>
    </dl>
  );
}

export function BookingConfirm({
  state,
  dispatch,
  now,
  signedIn,
  holdPending,
  submitting,
  retrySeconds,
  onSubmit,
  onRetryHold,
}: Props) {
  if (state.done) {
    return (
      <section className="khach-card" role="status">
        <h2 tabIndex={-1}>{t('booking.done.title')}</h2>
        <p>{t('booking.done.body')}</p>
        <Link className="khach-action" href="/lich-hen">
          {t('booking.viewAppointments')}
        </Link>
      </section>
    );
  }

  const noteLength = state.note.length;
  const remaining = state.hold === null ? null : holdRemainingMs(state.hold.expiresAt, now);
  const ready = signedIn && canSubmit(state, now) && !submitting;

  return (
    <div>
      <h2 tabIndex={-1}>{t('booking.steps.confirm')}</h2>
      <Summary state={state} />
      {remaining !== null && (
        <p className="khach-clock" role="timer">
          {t('booking.clock', { time: formatClock(remaining) })}
        </p>
      )}
      {signedIn && holdPending && <p role="status">{t('booking.holding')}</p>}
      <div>
        <label htmlFor="khach-note">{t('booking.note')}</label>
        <textarea
          aria-describedby={
            noteLength > NOTE_MAX ? 'khach-note-count khach-note-error' : 'khach-note-count'
          }
          aria-invalid={noteLength > NOTE_MAX ? true : undefined}
          className="khach-field"
          id="khach-note"
          maxLength={NOTE_MAX}
          onChange={(event) => dispatch({ type: 'note', note: event.target.value })}
          value={state.note}
        />
        <p id="khach-note-count">{t('booking.noteCount', { n: noteLength })}</p>
        {noteLength > NOTE_MAX && (
          <p id="khach-note-error" role="alert">
            {t('booking.noteTooLong')}
          </p>
        )}
      </div>
      {state.notice !== null && state.notice !== 'needLogin' && (
        <BookingNotice
          kind={state.notice}
          onRetry={state.hold === null ? onRetryHold : onSubmit}
          retrySeconds={retrySeconds}
        />
      )}
      {signedIn ? (
        <button className="khach-action" disabled={!ready} onClick={onSubmit} type="button">
          {submitting ? t('booking.sending') : t('booking.submit')}
        </button>
      ) : (
        <Link className="khach-action" href="/dang-nhap?tiep-tuc=/dat-lich">
          {t('booking.signIn')}
        </Link>
      )}
    </div>
  );
}
