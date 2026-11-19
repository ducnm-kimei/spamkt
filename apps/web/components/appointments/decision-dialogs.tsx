'use client';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useAppointmentMutation, type AppointmentDetail } from '@/lib/appointments/detail';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { unwrap } from '@/lib/api/client';
import { appointmentErrorKey } from '@/lib/appointments/detail';
import { useToast } from '@/components/ui/toast';

export function AppointmentDecisionDialog({
  mode,
  appointment,
  onClose,
}: Readonly<{
  mode: 'confirm' | 'propose' | 'reject' | 'cancel';
  appointment: AppointmentDetail;
  onClose: () => void;
}>) {
  const t = useTranslations('appointments.detail');
  const { toast } = useToast();
  const session = useAuthSession();
  const mutation = useAppointmentMutation(appointment.id);
  const queryClient = useQueryClient();
  const [performer, setPerformer] = useState('');
  const [startsAt, setStartsAt] = useState(() => localDateTime(appointment.startsAt));
  const [resourceId, setResourceId] = useState(appointment.resourceId ?? '');
  const [reason, setReason] = useState<'customer_request' | 'unavailable' | 'other'>('unavailable');
  const [note, setNote] = useState('');
  const availabilityDate =
    mode === 'propose'
      ? startsAt.slice(0, 10)
      : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
          new Date(appointment.startsAt),
        );
  const availability = useQuery({
    queryKey: ['appointments', 'availability', appointment.id, availabilityDate, performer],
    enabled: mode !== 'reject',
    queryFn: () =>
      unwrap(
        session.api().GET('/appointments/availability', {
          params: {
            query: {
              branchId: appointment.branchId,
              serviceId: appointment.serviceId,
              date: availabilityDate,
              excludeAppointmentId: appointment.id,
              ...(performer ? { performerUserId: performer } : {}),
            },
          },
        }),
      ),
  });
  const resources = useQuery({
    queryKey: ['branches', appointment.branchId, 'resources'],
    enabled: mode === 'confirm',
    queryFn: () =>
      unwrap(
        session.api().GET('/branches/{branchId}/resources', {
          params: { path: { branchId: appointment.branchId } },
        }),
      ),
  });
  const selectedSlotTime = mode === 'propose' ? vietnamIso(startsAt) : appointment.startsAt;
  const selectedSlot = availability.data?.slots.find(
    (slot) => new Date(slot.startsAt).valueOf() === new Date(selectedSlotTime).valueOf(),
  );
  const canSubmit =
    mode === 'confirm'
      ? Boolean(performer)
      : mode === 'propose'
        ? Boolean(
            selectedSlot?.free &&
            selectedSlot.performers.some((person) => person.userId === performer && person.free),
          )
        : true;
  const decision = mode === 'cancel' ? 'cancel' : mode;
  const submit = () =>
    mutation.mutate(
      {
        action: decision,
        version: appointment.version,
        ...(mode === 'confirm'
          ? { performerUserId: performer || undefined, resourceId: resourceId || undefined }
          : {}),
        ...(mode === 'propose' ? { startsAt: selectedSlotTime } : {}),
        ...(mode === 'reject' || mode === 'cancel'
          ? { reasonCode: reason, note: note || undefined }
          : {}),
      },
      {
        onSuccess: onClose,
        onError: (error) => {
          const key = appointmentErrorKey(error);
          if (key === 'forbidden') toast({ title: t('errors.forbidden'), kind: 'error' });
          if (key === 'slotTaken') void availability.refetch();
          if (['slotTaken', 'versionConflict', 'invalidTransition'].includes(key))
            void queryClient.refetchQueries({
              queryKey: ['appointments', 'detail', appointment.id],
            });
        },
      },
    );
  return (
    <Dialog
      open
      title={t(
        mode === 'confirm'
          ? 'confirmTitle'
          : mode === 'propose'
            ? 'proposeTitle'
            : mode === 'cancel'
              ? 'cancelTitle'
              : 'rejectTitle',
      )}
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button disabled={mutation.isPending || !canSubmit} onClick={submit}>
            {t(
              mode === 'confirm'
                ? 'confirm'
                : mode === 'propose'
                  ? 'propose'
                  : mode === 'cancel'
                    ? 'cancelAppointment'
                    : 'reject',
            )}
          </Button>
        </>
      }
    >
      {mode === 'confirm' ? (
        <fieldset className="grid gap-2 text-sm">
          <legend>{t('performer')}</legend>
          {(selectedSlot?.performers ?? availability.data?.slots[0]?.performers ?? []).map(
            (person) => (
              <label key={person.userId} className="flex items-center gap-2">
                <input
                  type="radio"
                  name="appointment-performer"
                  disabled={!person.free}
                  checked={performer === person.userId}
                  onChange={() => setPerformer(person.userId)}
                />
                {person.name} {!person.free ? <span>{t('busy')}</span> : null}
              </label>
            ),
          )}
          {!performer ? (
            <p role="alert" className="text-danger">
              {t('performerRequired')}
            </p>
          ) : null}
          <label className="grid gap-1">
            {t('resource')}
            <select
              value={resourceId}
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
        </fieldset>
      ) : null}
      {mode === 'propose' ? (
        <>
          <label className="grid gap-1 text-sm">
            {t('date')}
            <Input
              type="date"
              value={availabilityDate}
              onChange={(event) => setStartsAt(`${event.target.value}T09:00`)}
            />
          </label>
          <label className="grid gap-1 text-sm">
            {t('performer')}
            <select
              value={performer}
              onChange={(event) => setPerformer(event.target.value)}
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
                  slot.performers.some((person) => person.userId === performer && person.free),
              ) ?? []
            ).map((slot) => (
              <Button
                key={slot.startsAt}
                type="button"
                variant={selectedSlotTime === slot.startsAt ? 'default' : 'outline'}
                onClick={() => setStartsAt(localDateTime(slot.startsAt))}
              >
                {new Intl.DateTimeFormat('vi-VN', {
                  timeZone: 'Asia/Ho_Chi_Minh',
                  hour: '2-digit',
                  minute: '2-digit',
                }).format(new Date(slot.startsAt))}
              </Button>
            ))}
          </div>
        </>
      ) : null}
      {mutation.isError ? (
        <p role="alert" className="text-sm text-danger">
          {t(`errors.${appointmentErrorKey(mutation.error)}`)}
        </p>
      ) : null}
      {mode === 'reject' || mode === 'cancel' ? (
        <fieldset className="grid gap-2 text-sm">
          <legend>{t('reason')}</legend>
          {(['customer_request', 'unavailable', 'other'] as const).map((value) => (
            <label key={value}>
              <input type="radio" checked={reason === value} onChange={() => setReason(value)} />{' '}
              {t(`reasons.${value}`)}
            </label>
          ))}
          <textarea
            maxLength={300}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            aria-label={t('note')}
            className="min-h-20 rounded-control border border-line p-2"
          />
        </fieldset>
      ) : null}
    </Dialog>
  );
}

function localDateTime(value: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(value));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}
function vietnamIso(value: string) {
  return new Date(`${value}:00+07:00`).toISOString();
}
