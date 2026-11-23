'use client';

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { localDate, type Appointment } from '@/lib/appointments/model';
import type { Me } from '@/lib/auth/use-me';
import {
  STEP,
  gridRows,
  minuteLabel,
  vnMinutes,
  type Performer,
  type ShiftSegment,
  type TimeOffItem,
} from '@/lib/shifts/grid';
import {
  canMove,
  checkMove,
  type MoveCheck,
  type MovableAppointment,
  type MoveTarget,
} from '@/lib/shifts/move';
import { moveErrorKey, useMoveAppointment } from '@/lib/shifts/use-move-appointment';

type Refusal = { userId: string; startMin: number; text: string };

export type ScheduleMoveApi = {
  canMove: (appt: Appointment) => boolean;
  open: (appt: Appointment) => void;
  tryMove: (appt: Appointment, target: MoveTarget) => MoveCheck;
  /** Id of the card being dragged (the drop target reads it; dataTransfer is the fallback). */
  dragRef: MutableRefObject<string | null>;
  refusal: Refusal | null;
};

const MoveContext = createContext<ScheduleMoveApi | null>(null);

/** null outside a provider: the cards then stay plain links. */
export const useScheduleMove = (): ScheduleMoveApi | null => useContext(MoveContext);

const selectClass =
  'h-11 min-w-0 rounded-control border border-line bg-surface-raised px-2 text-sm text-ink';

export function ScheduleMoveProvider({
  me,
  roster,
  shifts,
  timeOff,
  appts,
  children,
}: Readonly<{
  me: Pick<Me, 'permissions'>;
  roster: readonly Performer[];
  shifts: readonly ShiftSegment[];
  timeOff: readonly TimeOffItem[];
  appts: readonly Appointment[];
  children: ReactNode;
}>) {
  const t = useTranslations('schedule');
  const { toast } = useToast();
  const mutation = useMoveAppointment();
  const dragRef = useRef<string | null>(null);
  // Display only: a 403 turns the drag off until the page reloads.
  const [revoked, setRevoked] = useState(false);
  const [message, setMessage] = useState('');
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [dialogAppt, setDialogAppt] = useState<Appointment | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);

  const nameOf = (id: string) => roster.find((p) => p.userId === id)?.displayName ?? '';

  useEffect(() => {
    if (!focusId) return;
    // The grid and the mobile list both render the card; focus the one that is on screen.
    const cards = [...document.querySelectorAll<HTMLElement>(`[data-appointment-id="${focusId}"]`)];
    const card = cards.find((el) => el.offsetParent !== null) ?? cards[0];
    if (card) {
      card.focus();
      setFocusId(null);
    }
  }, [focusId, appts]);

  const tryMove = (appt: Appointment, target: MoveTarget): MoveCheck => {
    const name = nameOf(target.userId);
    const result = checkMove(appt as MovableAppointment, target, { shifts, timeOff, appts });
    if (!result.ok) {
      const text = t(`move.refused.${result.reason}`, { name });
      setMessage(text);
      setRefusal(
        result.reason === 'noop'
          ? null
          : { userId: target.userId, startMin: target.startMin, text },
      );
      return result;
    }
    setRefusal(null);
    setMessage('');
    mutation.mutate(
      { appt: appt as MovableAppointment, target, performerName: name },
      {
        onSuccess: () => {
          setMessage(t('move.moved', { time: minuteLabel(target.startMin), name }));
          setFocusId(appt.id);
        },
        onError: (error) => {
          const key = moveErrorKey(error);
          if (key === 'forbidden') setRevoked(true);
          if (key === 'generic') toast({ title: t('move.error.generic'), kind: 'error' });
          else setMessage(t(`move.error.${key}`));
        },
      },
    );
    return result;
  };

  const api: ScheduleMoveApi = {
    canMove: (appt) => !revoked && canMove(me, appt),
    open: setDialogAppt,
    tryMove,
    dragRef,
    refusal,
  };

  return (
    <MoveContext.Provider value={api}>
      {message ? (
        <p role="status" className="mb-2 text-sm text-ink">
          {message}
        </p>
      ) : (
        <p role="status" className="sr-only" />
      )}
      {children}
      {dialogAppt ? (
        <MoveDialog
          key={dialogAppt.id}
          appt={dialogAppt}
          roster={roster}
          shifts={shifts}
          appts={appts}
          onMove={tryMove}
          onClose={() => setDialogAppt(null)}
        />
      ) : null}
    </MoveContext.Provider>
  );
}

function MoveDialog({
  appt,
  roster,
  shifts,
  appts,
  onMove,
  onClose,
}: Readonly<{
  appt: Appointment;
  roster: readonly Performer[];
  shifts: readonly ShiftSegment[];
  appts: readonly Appointment[];
  onMove: (appt: Appointment, target: MoveTarget) => MoveCheck;
  onClose: () => void;
}>) {
  const t = useTranslations('schedule.move');
  const date = localDate(appt.startsAt);
  const rows = gridRows(date, shifts, appts);
  const [userId, setUserId] = useState(appt.performerUserId ?? '');
  const startNow = Math.floor(vnMinutes(appt.startsAt) / STEP) * STEP;
  const [startMin, setStartMin] = useState(String(startNow));
  const [error, setError] = useState('');
  const ready = Boolean(userId) && startMin !== '';
  const name = roster.find((p) => p.userId === userId)?.displayName ?? '';

  const confirm = () => {
    if (!ready) return;
    const result = onMove(appt, { userId, date, startMin: Number(startMin) });
    if (result.ok) onClose();
    else setError(t(`refused.${result.reason}`, { name }));
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('title')}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button onClick={confirm} aria-disabled={!ready}>
            {t('confirm')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium">
          <span>{t('person')}</span>
          <select
            className={selectClass}
            value={userId}
            onChange={(event) => setUserId(event.target.value)}
          >
            <option value="">{t('choose')}</option>
            {roster.map((p) => (
              <option key={p.userId} value={p.userId}>
                {p.displayName}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          <span>{t('time')}</span>
          <select
            className={selectClass}
            value={startMin}
            onChange={(event) => setStartMin(event.target.value)}
          >
            {rows.map((row) => (
              <option key={row.startMin} value={String(row.startMin)}>
                {row.label}
              </option>
            ))}
          </select>
        </label>
        {error ? (
          <Notice tone="danger" live>
            {error}
          </Notice>
        ) : null}
      </div>
    </Dialog>
  );
}
