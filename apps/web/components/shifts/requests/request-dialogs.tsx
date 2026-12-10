'use client';
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  REASON_MAX,
  buildSwapBody,
  buildTimeOffBody,
  draftError,
  emptyTimeOffDraft,
  errorKeyOf,
  swapDraftError,
  useRequestMutations,
  useSwapOptions,
  type SwapDraft,
  type TimeOffDraft,
} from '@/lib/shift/requests';

type Props = Readonly<{ userId: string; branchId: string; today: string; onClose: () => void }>;

const SELECT_CLASS =
  'h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-2 aria-invalid:border-danger';
const TEXTAREA_CLASS =
  'min-h-20 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-2 aria-invalid:border-danger';

function Field({
  id,
  label,
  children,
}: Readonly<{ id: string; label: string; children: ReactNode }>) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

export function TimeOffDialog({ userId, branchId, today, onClose }: Props) {
  const t = useTranslations('shiftRequests');
  const { createTimeOff } = useRequestMutations(userId, branchId);
  const [draft, setDraft] = useState<TimeOffDraft>(() => emptyTimeOffDraft(today));
  const [invalid, setInvalid] = useState<ReturnType<typeof draftError>>(null);
  const id = useId();
  const errorId = `${id}-error`;
  const message = invalid
    ? t(`fieldErrors.${invalid}`)
    : createTimeOff.isError
      ? t(`errors.${errorKeyOf(createTimeOff.error)}`)
      : null;
  const edit = (patch: Partial<TimeOffDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setInvalid(null);
    createTimeOff.reset();
  };
  const submit = () => {
    if (createTimeOff.isPending) return;
    const problem = draftError(draft, today);
    setInvalid(problem);
    if (problem) return;
    createTimeOff.mutate(buildTimeOffBody(draft), { onSuccess: onClose });
  };
  const flagged = invalid !== null;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('timeOffDialog')}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button aria-disabled={createTimeOff.isPending} onClick={submit}>
            {t('submit')}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        <fieldset className="min-w-0">
          <legend className="mb-2 text-sm font-medium">{t('period')}</legend>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            {(['all-day', 'morning', 'afternoon', 'custom'] as const).map((period) => (
              <label key={period} className="flex min-h-11 items-center gap-3 text-sm font-medium">
                <input
                  type="radio"
                  name={`${id}-period`}
                  value={period}
                  checked={draft.period === period}
                  onChange={() => edit({ period })}
                  className="size-5 shrink-0 accent-brand focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
                />
                {t(`periods.${period}`)}
              </label>
            ))}
          </div>
        </fieldset>
        {draft.period === 'all-day' ? (
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <Field id={`${id}-from`} label={t('fromDate')}>
              <Input
                id={`${id}-from`}
                type="date"
                min={today}
                value={draft.fromDate}
                aria-invalid={flagged}
                aria-describedby={message ? errorId : undefined}
                onChange={(event) => edit({ fromDate: event.target.value })}
              />
            </Field>
            <Field id={`${id}-to`} label={t('toDate')}>
              <Input
                id={`${id}-to`}
                type="date"
                min={draft.fromDate || today}
                value={draft.toDate}
                aria-invalid={flagged}
                onChange={(event) => edit({ toDate: event.target.value })}
              />
            </Field>
          </div>
        ) : (
          <div
            className={draft.period === 'custom' ? 'grid min-w-0 gap-4 sm:grid-cols-3' : 'min-w-0'}
          >
            <Field id={`${id}-date`} label={t('day')}>
              <Input
                id={`${id}-date`}
                type="date"
                min={today}
                value={draft.date}
                aria-invalid={flagged}
                aria-describedby={message ? errorId : undefined}
                onChange={(event) => edit({ date: event.target.value })}
              />
            </Field>
            {draft.period === 'custom' ? (
              <>
                <Field id={`${id}-start`} label={t('fromTime')}>
                  <Input
                    id={`${id}-start`}
                    type="time"
                    step={300}
                    value={draft.startTime}
                    aria-invalid={flagged}
                    onChange={(event) => edit({ startTime: event.target.value })}
                  />
                </Field>
                <Field id={`${id}-end`} label={t('toTime')}>
                  <Input
                    id={`${id}-end`}
                    type="time"
                    step={300}
                    value={draft.endTime}
                    aria-invalid={flagged}
                    onChange={(event) => edit({ endTime: event.target.value })}
                  />
                </Field>
              </>
            ) : null}
          </div>
        )}
        <Field id={`${id}-reason`} label={t('reason')}>
          <textarea
            id={`${id}-reason`}
            value={draft.reason}
            maxLength={REASON_MAX}
            className={TEXTAREA_CLASS}
            onChange={(event) => edit({ reason: event.target.value })}
          />
        </Field>
        {message ? <FormError id={errorId}>{message}</FormError> : null}
      </div>
    </Dialog>
  );
}

export function SwapDialog({ userId, branchId, today, onClose }: Props) {
  const t = useTranslations('shiftRequests');
  const { createSwap } = useRequestMutations(userId, branchId);
  const { shifts, templates } = useSwapOptions(userId, branchId, today);
  const [draft, setDraft] = useState<SwapDraft>({
    sourceWorkDate: '',
    targetWorkDate: today,
    targetTemplateId: '',
    reason: '',
  });
  const [invalid, setInvalid] = useState<ReturnType<typeof swapDraftError>>(null);
  const id = useId();
  const errorId = `${id}-error`;
  const own = (shifts.data?.items ?? []).filter((shift) => shift.userId === userId);
  const days = [...new Set(own.map((shift) => shift.workDate))].sort();
  const active = (templates.data?.items ?? []).filter((template) => template.status === 'active');
  const loadFailed = shifts.isError || templates.isError;
  const message = invalid
    ? t(`fieldErrors.${invalid}`)
    : createSwap.isError
      ? t(`errors.${errorKeyOf(createSwap.error)}`)
      : null;
  const edit = (patch: Partial<SwapDraft>) => {
    setDraft({ ...draft, ...patch });
    setInvalid(null);
    createSwap.reset();
  };
  const submit = () => {
    if (createSwap.isPending) return;
    const problem = swapDraftError(draft, today);
    setInvalid(problem);
    if (problem) return;
    createSwap.mutate(buildSwapBody(draft), { onSuccess: onClose });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('swapDialog')}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button aria-disabled={createSwap.isPending} onClick={submit}>
            {t('submit')}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        {loadFailed ? <FormError id={`${id}-load`}>{t('optionsError')}</FormError> : null}
        {!loadFailed && !shifts.isPending && days.length === 0 ? (
          <p className="text-sm text-ink-muted">{t('noOwnShift')}</p>
        ) : null}
        <Field id={`${id}-source`} label={t('sourceDay')}>
          <select
            id={`${id}-source`}
            value={draft.sourceWorkDate}
            className={SELECT_CLASS}
            aria-invalid={invalid === 'source'}
            aria-describedby={message ? errorId : undefined}
            onChange={(event) => edit({ sourceWorkDate: event.target.value })}
          >
            <option value="">{t('choose')}</option>
            {days.map((day) => (
              <option key={day} value={day}>
                {`${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`}
              </option>
            ))}
          </select>
        </Field>
        <Field id={`${id}-target`} label={t('targetDay')}>
          <Input
            id={`${id}-target`}
            type="date"
            min={today}
            value={draft.targetWorkDate}
            aria-invalid={invalid === 'target' || invalid === 'past'}
            onChange={(event) => edit({ targetWorkDate: event.target.value })}
          />
        </Field>
        <Field id={`${id}-template`} label={t('targetTemplate')}>
          <select
            id={`${id}-template`}
            value={draft.targetTemplateId}
            className={SELECT_CLASS}
            aria-invalid={invalid === 'template'}
            onChange={(event) => edit({ targetTemplateId: event.target.value })}
          >
            <option value="">{t('choose')}</option>
            {active.map((template) => (
              <option key={template.id} value={template.id}>
                {`${template.name} (${template.segments.map((s) => `${s.startsLocal}–${s.endsLocal}`).join(', ')})`}
              </option>
            ))}
          </select>
        </Field>
        <Field id={`${id}-reason`} label={t('reason')}>
          <textarea
            id={`${id}-reason`}
            value={draft.reason}
            maxLength={REASON_MAX}
            className={TEXTAREA_CLASS}
            onChange={(event) => edit({ reason: event.target.value })}
          />
        </Field>
        {message ? <FormError id={errorId}>{message}</FormError> : null}
      </div>
    </Dialog>
  );
}
