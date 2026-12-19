'use client';
import { useId, useState } from 'react';
import type { OverlapOverrideReasonCode } from '@spamkt/shared';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  useAppointmentMutation,
  type AppointmentDetail,
  type AppointmentMutationInput,
} from '@/lib/appointments/detail';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { unwrap } from '@/lib/api/client';
import { appointmentErrorKey } from '@/lib/appointments/detail';
import { useToast } from '@/components/ui/toast';
import { Notice } from '@/components/ui/notice';
import { formatHHmm, parseExactStart, sameInstant } from '@/lib/appointments/exact-time';
import { localDate } from '@/lib/appointments/model';
import { ExactTimeField } from './exact-time-field';
import { OverlapOverrideDialog } from './overlap-override-dialog';

export function AppointmentDecisionDialog({
  mode,
  appointment,
  onClose,
}: Readonly<{
  mode: 'confirm' | 'propose' | 'reject' | 'cancel' | 'delete';
  appointment: AppointmentDetail;
  onClose: () => void;
}>) {
  const t = useTranslations('appointments.detail');
  const { toast } = useToast();
  const session = useAuthSession();
  const mutation = useAppointmentMutation(appointment.id);
  const errorKey = mutation.isError ? appointmentErrorKey(mutation.error) : null;
  const formId = useId();
  const [performer, setPerformer] = useState(
    mode === 'confirm' ? (appointment.performerUserId ?? '') : '',
  );
  const [date, setDate] = useState(() => localDate(appointment.startsAt));
  const [startsAt, setStartsAt] = useState('');
  const [timeText, setTimeText] = useState('');
  const [resourceId, setResourceId] = useState(appointment.resourceId ?? '');
  const [reason, setReason] = useState<'customer_request' | 'unavailable' | 'other'>('unavailable');
  const [note, setNote] = useState('');
  const [asking, setAsking] = useState(false);
  const availabilityDate = mode === 'propose' ? date : localDate(appointment.startsAt);
  const availability = useQuery({
    queryKey: [
      'appointments',
      'availability',
      appointment.id,
      appointment.branchId,
      appointment.serviceId,
      availabilityDate,
    ],
    enabled: (mode === 'confirm' || mode === 'propose') && Boolean(availabilityDate),
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/appointments/availability', {
          params: {
            query: {
              branchId: appointment.branchId,
              serviceId: appointment.serviceId,
              date: availabilityDate,
              excludeAppointmentId: appointment.id,
            },
          },
          signal,
        }),
      ),
  });
  const resources = useQuery({
    queryKey: ['branches', appointment.branchId, 'resources'],
    enabled: mode === 'confirm',
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/branches/{branchId}/resources', {
          params: { path: { branchId: appointment.branchId } },
          signal,
        }),
      ),
  });
  const selectedSlotTime = mode === 'propose' ? startsAt : appointment.startsAt;
  const selectedSlot = availability.data?.slots.find(
    (slot) => new Date(slot.startsAt).valueOf() === new Date(selectedSlotTime).valueOf(),
  );
  const exactStartAllowed = availability.data?.exactStartAllowed === true;
  const exact = mode === 'propose' && exactStartAllowed;
  const offGrid = exact && Boolean(startsAt) && !selectedSlot;
  const offGridConfirm =
    mode === 'confirm' && exactStartAllowed && Boolean(availability.data) && !selectedSlot;
  const confirmPerformers = offGridConfirm
    ? (availability.data?.performers ?? []).map((person) => ({
        ...person,
        free: true,
        overlappable: false,
      }))
    : (selectedSlot?.performers ?? []);
  // S18-02: with the tenant policy `staff_override` a busy performer can still be approved after a
  // reason (the API audits it); otherwise busy performers stay locked.
  const overlapAllowed = availability.data?.overlapOverrideAllowed === true;
  const chosen = confirmPerformers.find((person) => person.userId === performer);
  const chosenUnavailable =
    mode === 'confirm' &&
    Boolean(performer) &&
    availability.data !== undefined &&
    !availability.isFetching &&
    !availability.isError &&
    chosen === undefined;
  // Only a performer who is on shift and blocked by another appointment can be overridden; the API
  // flags that as `overlappable` (an off-shift or held performer stays locked).
  const canOverride = (person: { free: boolean; overlappable: boolean }) =>
    overlapAllowed && !person.free && person.overlappable;
  const needsOverride = mode === 'confirm' && chosen !== undefined && canOverride(chosen);
  const exactBusyId = `${formId}-exact-busy`;
  const exactBusy =
    exact &&
    Boolean(startsAt) &&
    Boolean(availability.data) &&
    !availability.isFetching &&
    !availability.isError &&
    Boolean(
      selectedSlot &&
      (!selectedSlot.free ||
        (Boolean(performer) &&
          !selectedSlot.performers.some((person) => person.userId === performer && person.free))),
    );
  const canSubmit =
    mode === 'confirm'
      ? !availability.isFetching &&
        confirmPerformers.some(
          (person) => person.userId === performer && (person.free || canOverride(person)),
        )
      : mode === 'propose'
        ? !availability.isFetching &&
          Boolean(performer) &&
          (offGrid ||
            Boolean(
              selectedSlot?.free &&
              selectedSlot.performers.some((person) => person.userId === performer && person.free),
            ))
        : true;
  const close = () => {
    if (!mutation.isPending) onClose();
  };
  const submit = (override?: OverlapOverrideReasonCode) => {
    if (!canSubmit || mutation.isPending) return;
    if (needsOverride && !override) {
      setAsking(true);
      return;
    }
    const version = appointment.version;
    const input: AppointmentMutationInput =
      mode === 'confirm'
        ? {
            action: mode,
            version,
            performerUserId: performer,
            ...(resourceId ? { resourceId } : {}),
            ...(needsOverride && override ? { overrideReasonCode: override } : {}),
          }
        : mode === 'propose'
          ? { action: mode, version, startsAt: selectedSlotTime }
          : mode === 'delete'
            ? { action: 'cancel', version, reasonCode: 'other', notifyCustomer: false }
            : { action: mode, version, reasonCode: reason, ...(note ? { note } : {}) };
    mutation.mutate(input, {
      onSuccess: onClose,
      onError: (error) => {
        const key = appointmentErrorKey(error);
        if (key === 'forbidden') toast({ title: t('errors.forbidden'), kind: 'error' });
        if (key === 'notFound' || key === 'forbidden') close();
        if (
          (key === 'slotTaken' || key === 'versionConflict' || key === 'startNotOnStep') &&
          (mode === 'confirm' || mode === 'propose')
        )
          void availability.refetch();
        if (mode === 'propose' && (key === 'slotTaken' || key === 'startNotOnStep')) {
          setStartsAt('');
          setTimeText('');
        }
      },
    });
  };
  return (
    <>
      <Dialog
        open
        title={t(
          mode === 'confirm'
            ? 'confirmTitle'
            : mode === 'propose'
              ? 'proposeTitle'
              : mode === 'cancel'
                ? 'cancelTitle'
                : mode === 'delete'
                  ? 'deleteTitle'
                  : 'rejectTitle',
        )}
        onOpenChange={(open) => !open && close()}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" disabled={mutation.isPending} onClick={close}>
              {t('cancel')}
            </Button>
            <Button type="submit" form={formId} disabled={mutation.isPending || !canSubmit}>
              {t(
                mode === 'confirm'
                  ? 'confirm'
                  : mode === 'propose'
                    ? 'propose'
                    : mode === 'cancel'
                      ? 'cancelAppointment'
                      : mode === 'delete'
                        ? 'deleteAppointment'
                        : 'reject',
              )}
            </Button>
          </>
        }
      >
        <p className="text-sm text-ink-muted">
          {appointment.serviceName} ·{' '}
          {new Intl.DateTimeFormat('vi-VN', {
            timeZone: 'Asia/Ho_Chi_Minh',
            dateStyle: 'short',
            timeStyle: 'short',
          }).format(new Date(appointment.startsAt))}
        </p>
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          className="grid gap-4"
          aria-busy={mutation.isPending}
        >
          <fieldset disabled={mutation.isPending} className="grid gap-4">
            {mode === 'confirm' || mode === 'propose' ? (
              availability.isPending ? (
                <p role="status">{t('loadingAvailability')}</p>
              ) : availability.isError ? (
                <Notice tone="danger" live>
                  {t(`errors.${appointmentErrorKey(availability.error)}`)}
                  <Button variant="outline" onClick={() => void availability.refetch()}>
                    {t('retry')}
                  </Button>
                </Notice>
              ) : null
            ) : null}
            {mode === 'confirm' ? (
              <fieldset className="grid gap-2 text-sm">
                <legend>{t('performer')}</legend>
                {confirmPerformers.map((person) => (
                  <label key={person.userId} className="flex min-h-11 items-center gap-2">
                    <input
                      type="radio"
                      name={`${formId}-performer`}
                      disabled={!person.free && !canOverride(person)}
                      aria-invalid={errorKey === 'performerNotQualified'}
                      aria-describedby={
                        errorKey === 'performerNotQualified'
                          ? `${formId}-performer-error`
                          : undefined
                      }
                      checked={performer === person.userId}
                      onChange={() => setPerformer(person.userId)}
                    />
                    {person.name}{' '}
                    {!person.free ? (
                      <span>{t(canOverride(person) ? 'busyOverlap' : 'busy')}</span>
                    ) : null}
                  </label>
                ))}
                {errorKey === 'performerNotQualified' ? (
                  <p id={`${formId}-performer-error`} role="alert" className="text-danger">
                    {t('errors.performerNotQualified')}
                  </p>
                ) : null}
                {availability.data &&
                !selectedSlot &&
                (!exactStartAllowed || confirmPerformers.length === 0) ? (
                  <p role="status">{t('noSlot')}</p>
                ) : null}
                {!performer ? (
                  <p role="alert" className="text-danger">
                    {t('performerRequired')}
                  </p>
                ) : chosenUnavailable ? (
                  <p role="alert" className="text-danger">
                    {t('bookedPerformerUnavailable')}
                  </p>
                ) : null}
                <label className="grid gap-1">
                  {t('resource')}
                  <select
                    value={resourceId}
                    aria-invalid={errorKey === 'resourceInUse'}
                    aria-describedby={
                      errorKey === 'resourceInUse' ? `${formId}-resource-error` : undefined
                    }
                    onChange={(event) => setResourceId(event.target.value)}
                    className="h-11 rounded-control border border-line bg-surface-raised px-2"
                  >
                    <option value="">{t('resourceOptional')}</option>
                    {resources.data?.items.map((resource) => (
                      <option key={resource.id} value={resource.id}>
                        {resource.name}
                      </option>
                    ))}
                  </select>
                </label>
                {errorKey === 'resourceInUse' ? (
                  <p id={`${formId}-resource-error`} role="alert" className="text-danger">
                    {t('errors.resourceInUse')}
                  </p>
                ) : null}
                {resources.isError ? (
                  <Notice tone="danger" live>
                    {t(`errors.${appointmentErrorKey(resources.error)}`)}
                    <Button variant="outline" onClick={() => void resources.refetch()}>
                      {t('retry')}
                    </Button>
                  </Notice>
                ) : null}
              </fieldset>
            ) : null}
            {mode === 'propose' ? (
              <>
                <label className="grid gap-1 text-sm">
                  {t('date')}
                  <Input
                    type="date"
                    value={availabilityDate}
                    onChange={(event) => {
                      setDate(event.target.value);
                      setStartsAt('');
                      setTimeText('');
                    }}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  {t('performer')}
                  <select
                    value={performer}
                    onChange={(event) => {
                      setPerformer(event.target.value);
                      setStartsAt('');
                      setTimeText('');
                    }}
                    className="h-11 rounded-control border border-line bg-surface-raised px-2"
                  >
                    <option value="">{t('performerPlaceholder')}</option>
                    {(
                      availability.data?.slots
                        .flatMap((slot) => slot.performers)
                        .filter(
                          (person, index, people) =>
                            people.findIndex((item) => item.userId === person.userId) === index,
                        ) ?? []
                    ).map((person) => (
                      <option key={person.userId} value={person.userId}>
                        {person.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="flex flex-wrap gap-2">
                  {(
                    availability.data?.slots.filter(
                      (slot) =>
                        slot.free &&
                        slot.performers.some(
                          (person) => person.userId === performer && person.free,
                        ),
                    ) ?? []
                  ).map((slot) => (
                    <Button
                      key={slot.startsAt}
                      type="button"
                      variant={sameInstant(selectedSlotTime, slot.startsAt) ? 'default' : 'outline'}
                      aria-pressed={sameInstant(selectedSlotTime, slot.startsAt)}
                      onClick={() => {
                        setStartsAt(slot.startsAt);
                        setTimeText(formatHHmm(slot.startsAt));
                      }}
                    >
                      {new Intl.DateTimeFormat('vi-VN', {
                        timeZone: 'Asia/Ho_Chi_Minh',
                        hour: '2-digit',
                        minute: '2-digit',
                      }).format(new Date(slot.startsAt))}
                    </Button>
                  ))}
                </div>
                {exact ? (
                  <ExactTimeField
                    value={timeText}
                    onChange={(text) => {
                      setTimeText(text);
                      setStartsAt(parseExactStart(availabilityDate, text) ?? '');
                    }}
                    errorId={exactBusy ? exactBusyId : undefined}
                    invalid={exactBusy}
                  />
                ) : null}
                {exactBusy ? (
                  <p id={exactBusyId} role="status" className="text-sm text-danger">
                    {t('exactTimeBusy')}
                  </p>
                ) : null}
                {availability.data &&
                performer &&
                !availability.data.slots.some(
                  (item) =>
                    item.free &&
                    item.performers.some((person) => person.free && person.userId === performer),
                ) ? (
                  <p role="status">{t('noSlot')}</p>
                ) : null}
              </>
            ) : null}
            {errorKey &&
            !(
              mode === 'confirm' &&
              (errorKey === 'performerNotQualified' || errorKey === 'resourceInUse')
            ) ? (
              <p role="alert" className="text-sm text-danger">
                {t(`errors.${appointmentErrorKey(mutation.error)}`)}
              </p>
            ) : null}
            {mode === 'delete' ? (
              <p role="status" className="text-sm text-ink-muted">
                {t('deleteHint')}
              </p>
            ) : null}
            {mode === 'reject' || mode === 'cancel' ? (
              <fieldset className="grid gap-2 text-sm">
                <legend>{t('reason')}</legend>
                {(['customer_request', 'unavailable', 'other'] as const).map((value) => (
                  <label key={value} className="flex min-h-11 items-center gap-2">
                    <input
                      type="radio"
                      name={`${formId}-reason`}
                      checked={reason === value}
                      onChange={() => setReason(value)}
                    />{' '}
                    {t(`reasons.${value}`)}
                  </label>
                ))}
                <textarea
                  maxLength={300}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  aria-label={t('note')}
                  className="min-h-20 rounded-control border border-line bg-surface-raised p-2 text-ink focus-visible:outline-2 focus-visible:outline-brand"
                />
              </fieldset>
            ) : null}
          </fieldset>
        </form>
      </Dialog>
      {asking ? (
        <OverlapOverrideDialog
          time={new Intl.DateTimeFormat('vi-VN', {
            timeZone: 'Asia/Ho_Chi_Minh',
            hour: '2-digit',
            minute: '2-digit',
          }).format(new Date(appointment.startsAt))}
          pending={mutation.isPending}
          onConfirm={(code) => {
            setAsking(false);
            submit(code);
          }}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}
