'use client';

import type { OverlapOverrideReasonCode } from '@spamkt/shared';
import { LoaderCircle } from 'lucide-react';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { customerLabel } from '@/lib/appointments/customer-label';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import type { AppointmentDetail } from '@/lib/appointments/detail';
import {
  buildCreateBody,
  buildUpdateBody,
  canConfirmNow,
  formErrorKey,
  withOverride,
} from '@/lib/appointments/form';
import { formatHHmm, parseExactStart } from '@/lib/appointments/exact-time';
import { localDate } from '@/lib/appointments/model';
import {
  useAppointmentAvailability,
  useAppointmentResources,
  useAppointmentServices,
  useReloadAppointment,
  useSaveAppointment,
  type PickerCustomer,
} from '@/lib/appointments/queries';
import { can, type Me } from '@/lib/auth/use-me';
import { CustomerPicker } from './customer-picker';
import { ExactTimeField } from './exact-time-field';
import { OverlapOverrideDialog } from './overlap-override-dialog';

const hour = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
});
const control =
  'min-h-11 w-full rounded-control border border-line bg-surface-raised px-3 py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand aria-invalid:border-danger';

function Field({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <label className="grid min-w-0 gap-1">
      <span className="text-sm font-medium">{label}</span>
      {children}
    </label>
  );
}

export function AppointmentForm({
  me,
  date,
  appointment,
  initialCustomer,
  initialBranchId,
  onClose,
  onAccessLost = onClose,
}: Readonly<{
  me: Me;
  date: string;
  appointment?: AppointmentDetail;
  initialCustomer?: Pick<PickerCustomer, 'id' | 'name'>;
  initialBranchId?: string;
  onClose: () => void;
  onAccessLost?: () => void;
}>) {
  const t = useTranslations('appointments.form');
  const detail = useTranslations('appointments.detail');
  const unnamed = useTranslations('appointments')('unnamedCustomer');
  const { toast } = useToast();
  const formId = useId();
  const save = useSaveAppointment();
  const reload = useReloadAppointment();
  const [key] = useState(() => (appointment ? '' : crypto.randomUUID()));
  const [original, setOriginal] = useState(appointment);
  const [customer, setCustomer] = useState<Pick<PickerCustomer, 'id' | 'name'> | null>(
    initialCustomer ?? null,
  );
  const [branch, setBranch] = useState(initialBranchId ?? '');
  const [service, setService] = useState('');
  const [day, setDay] = useState(() => (original ? localDate(original.startsAt) : date));
  const [startsAt, setStartsAt] = useState(original?.startsAt ?? '');
  const [timeText, setTimeText] = useState(() => (original ? formatHHmm(original.startsAt) : ''));
  const [performerUserId, setPerformer] = useState(original?.performerUserId ?? '');
  const [resourceId, setResource] = useState(original?.resourceId ?? '');
  const [internalNote, setNote] = useState(original?.internalNote ?? '');
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<ReturnType<typeof formErrorKey> | null>(null);
  const [latest, setLatest] = useState<AppointmentDetail>();
  const [reloading, setReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const [asking, setAsking] = useState(false);

  const pickTime = (iso: string) => {
    setStartsAt(iso);
    setTimeText(iso ? formatHHmm(iso) : '');
  };
  const clearTime = () => pickTime('');

  const createScope = me.permissions['appointment.create'];
  const approveScope = me.permissions['appointment.approve'];
  const branches = me.branches.filter(
    ({ id }) =>
      createScope &&
      (createScope.all ||
        createScope.branchIds.includes(id) ||
        createScope.assigned ||
        createScope.own),
  ); // For related scopes the API uses membership coverage, already reflected by me.branches.
  const branchId = original?.branchId ?? (branches.some(({ id }) => id === branch) ? branch : '');
  const serviceId = original?.serviceId ?? service;
  const showConfirm =
    !original &&
    Boolean(
      branchId &&
      can(me, 'appointment.approve') &&
      (approveScope?.all || approveScope?.branchIds.includes(branchId)),
    );
  const confirming = showConfirm && checked;
  const canSchedule = !original || original.status === 'confirmed';
  const services = useAppointmentServices(canSchedule ? branchId : '');
  const offered = services.data?.filter(({ enabled }) => enabled) ?? [];
  const selectedService = services.data?.find(({ service: item }) => item.id === serviceId);
  const resourceKind = selectedService?.service.resourceKind;
  const settings = me.permissions['booking.settings'];
  const canListResources = Boolean(settings?.all || settings?.branchIds.includes(branchId));
  const showResource = Boolean(canSchedule && (original || confirming) && resourceKind);
  const resources = useAppointmentResources(branchId, showResource && canListResources);
  const resourceOptions = canListResources
    ? resources.data?.items.filter(
        ({ kind, status }) => kind === resourceKind && status === 'active',
      )
    : undefined;
  const availabilityParams = {
    branchId,
    serviceId,
    date: day,
    ...(original ? { excludeAppointmentId: original.id } : {}),
  };
  const availability = useAppointmentAvailability(availabilityParams, canSchedule);
  const filtered = useAppointmentAvailability(
    { ...availabilityParams, performerUserId },
    canSchedule && Boolean(performerUserId),
  );
  const grid = performerUserId ? filtered : availability;
  const performers = new Map(
    [
      ...(availability.data?.performers ?? []),
      ...(availability.data?.slots.flatMap((slot) => slot.performers) ?? []),
    ].map((person) => [person.userId, person] as const),
  );
  const slots = grid.data?.slots ?? [];
  const selectedSlot = slots.find((slot) => Date.parse(slot.startsAt) === Date.parse(startsAt));
  const slotReady = Boolean(
    selectedSlot?.free &&
    !grid.isFetching &&
    !grid.isError &&
    (!performerUserId ||
      selectedSlot.performers.some((person) => person.userId === performerUserId && person.free)),
  );
  const exact = grid.data?.exactStartAllowed === true;
  const offGrid = exact && Boolean(startsAt) && !selectedSlot;
  const timeReady = slotReady || (offGrid && grid.isSuccess && !grid.isFetching && !grid.isError);
  const fields = {
    branchId,
    serviceId,
    customerId: customer?.id ?? '',
    startsAt,
    performerUserId,
    resourceId,
    internalNote,
  };
  const update = original ? buildUpdateBody(fields, original) : null;
  const moving = Boolean(update?.startsAt || update?.performerUserId || update?.resourceId);
  const overlapAllowed = grid.data?.overlapOverrideAllowed === true;
  const overlapSlot =
    overlapAllowed &&
    Boolean(selectedSlot) &&
    !selectedSlot?.free &&
    !grid.isFetching &&
    !grid.isError;
  const needsOverride = overlapSlot && (!original || moving);
  const exactBusy =
    exact &&
    Boolean(startsAt) &&
    grid.isSuccess &&
    !grid.isFetching &&
    !grid.isError &&
    !timeReady &&
    !needsOverride &&
    (!original || moving);
  const exactBusyId = `${formId}-exact-busy`;
  const pending = save.isPending || reloading;
  const resourceValid =
    !resourceKind ||
    Boolean(
      resourceId &&
      (resourceOptions?.some(({ id }) => id === resourceId) ||
        (!resourceOptions && resourceId === original?.resourceId)),
    );
  const ready =
    !pending &&
    error !== 'versionConflict' &&
    (original
      ? (!canSchedule || Boolean(startsAt)) &&
        (!moving ||
          (canSchedule && (timeReady || overlapSlot) && services.isSuccess && resourceValid))
      : Boolean(
          can(me, 'customer.view') &&
          customer &&
          branchId &&
          selectedService?.enabled &&
          (timeReady || overlapSlot) &&
          (!confirming || (canConfirmNow(fields, Boolean(resourceKind)) && resourceValid)),
        ));

  const close = () => {
    if (!pending) onClose();
  };
  const leaveIfInaccessible = (code: ReturnType<typeof formErrorKey>) => {
    if (code === 'forbidden') toast({ title: detail('errors.forbidden'), kind: 'error' });
    if (code === 'notFound') toast({ title: detail('errors.notFound'), kind: 'error' });
    if (code === 'forbidden' || code === 'notFound') onAccessLost();
  };
  const loadLatest = async (id: string) => {
    setReloading(true);
    setReloadFailed(false);
    try {
      const record = await reload(id);
      if (record.allowedActions.includes('edit')) setLatest(record);
      else leaveIfInaccessible('notFound');
    } catch (cause) {
      leaveIfInaccessible(formErrorKey(cause));
      setReloadFailed(true);
    } finally {
      setReloading(false);
    }
  };
  const applyLatest = () => {
    if (!latest || !update) return;
    const nextTime = update.startsAt ?? latest.startsAt;
    setDay(localDate(nextTime));
    pickTime(nextTime);
    setPerformer(update.performerUserId ?? latest.performerUserId ?? '');
    setResource(update.resourceId ?? latest.resourceId ?? '');
    if (!('internalNote' in update)) setNote(latest.internalNote ?? '');
    setOriginal(latest);
    setLatest(undefined);
    setError(null);
  };
  const send = async (override?: OverlapOverrideReasonCode) => {
    setError(null);
    try {
      await save.mutateAsync(
        original && update
          ? { id: original.id, body: withOverride(update, override) }
          : {
              key,
              body: withOverride(
                buildCreateBody(
                  { ...fields, resourceId: confirming ? resourceId : '' },
                  showConfirm,
                  checked,
                ),
                override,
              ),
            },
      );
      onClose();
    } catch (cause) {
      const code = formErrorKey(cause);
      setError(code);
      leaveIfInaccessible(code);
      if (code === 'slotTaken') {
        clearTime();
        void grid.refetch();
      }
      if (code === 'startNotOnStep') {
        clearTime();
        void grid.refetch();
      }
      if (code === 'versionConflict' && original) await loadLatest(original.id);
    }
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ready) return;
    if (update && Object.keys(update).length === 1) {
      onClose();
      return;
    }
    if (needsOverride) {
      setAsking(true);
      return;
    }
    await send();
  };
  const loadError = (retry: () => void) => (
    <Notice tone="danger" live>
      {t('loadError')}{' '}
      <Button variant="ghost" onClick={retry}>
        {t('retry')}
      </Button>
    </Notice>
  );
  const inlineError = (field: 'performerNotQualified' | 'resourceInUse') =>
    error === field ? (
      <p id={`${formId}-${field}`} role="alert" className="text-sm text-danger">
        {detail(`errors.${field}`)}
      </p>
    ) : null;

  return (
    <>
      <Dialog
        open
        title={t(original ? 'editTitle' : 'createTitle')}
        onOpenChange={(open) => !open && close()}
        className="max-w-xl"
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" disabled={pending} onClick={close}>
              {detail('cancel')}
            </Button>
            <Button type="submit" form={formId} disabled={!ready}>
              {pending ? (
                <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" />
              ) : null}
              {t(original || showConfirm ? 'save' : 'sendPending')}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          onSubmit={(event) => void submit(event)}
          aria-busy={pending}
          className="grid gap-3"
        >
          <fieldset
            disabled={pending || error === 'versionConflict'}
            className="grid min-w-0 gap-3"
          >
            {original ? (
              <Field label={t('customer')}>
                <Input readOnly value={customerLabel(original.customer.name, unnamed)} />
              </Field>
            ) : (
              <CustomerPicker me={me} value={customer} onChange={setCustomer} />
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('branch')}>
                {original ? (
                  <Input
                    readOnly
                    value={
                      me.branches.find(({ id }) => id === branchId)?.name ?? t('unknownBranch')
                    }
                  />
                ) : (
                  <select
                    className={control}
                    value={branchId}
                    onChange={(event) => {
                      setBranch(event.target.value);
                      setService('');
                      setPerformer('');
                      setResource('');
                      clearTime();
                      setChecked(false);
                      setError(null);
                    }}
                  >
                    <option value="">{t(branches.length ? 'chooseBranch' : 'noBranches')}</option>
                    {branches.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label={t('service')}>
                {original ? (
                  <Input readOnly value={original.serviceName} />
                ) : (
                  <select
                    className={control}
                    value={serviceId}
                    disabled={!branchId || services.isPending}
                    onChange={(event) => {
                      setService(event.target.value);
                      setPerformer('');
                      setResource('');
                      clearTime();
                      setError(null);
                    }}
                  >
                    <option value="">
                      {t(
                        branchId && services.isFetching
                          ? 'loadingServices'
                          : services.isSuccess && !offered.length
                            ? 'noServices'
                            : 'chooseService',
                      )}
                    </option>
                    {offered.map(({ service: item }) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
            {services.isError ? loadError(() => void services.refetch()) : null}
            {canSchedule ? (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="grid gap-1">
                    <Field label={detail('performer')}>
                      <select
                        className={control}
                        value={performerUserId}
                        disabled={!availability.data}
                        aria-invalid={error === 'performerNotQualified'}
                        aria-describedby={
                          error === 'performerNotQualified'
                            ? `${formId}-performerNotQualified`
                            : undefined
                        }
                        onChange={(event) => {
                          setPerformer(event.target.value);
                          clearTime();
                          setError(null);
                        }}
                      >
                        <option value="" disabled={Boolean(original?.performerUserId)}>
                          {t('anyPerformer')}
                        </option>
                        {performerUserId && !performers.has(performerUserId) ? (
                          <option value={performerUserId} disabled>
                            {original?.performerUserId === performerUserId
                              ? (original.performerName ?? t('unavailablePerformer'))
                              : t('unavailablePerformer')}
                          </option>
                        ) : null}
                        {[...performers.values()].map(({ userId, name }) => (
                          <option key={userId} value={userId}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {inlineError('performerNotQualified')}
                  </div>
                  <Field label={t('date')}>
                    <Input
                      type="date"
                      value={day}
                      onChange={(event) => {
                        setDay(event.target.value);
                        clearTime();
                        setError(null);
                      }}
                    />
                  </Field>
                </div>
                {showResource ? (
                  <Field label={detail('resource')}>
                    <select
                      className={control}
                      value={resourceId}
                      disabled={!resourceOptions}
                      aria-invalid={error === 'resourceInUse'}
                      aria-describedby={
                        error === 'resourceInUse' ? `${formId}-resourceInUse` : undefined
                      }
                      onChange={(event) => {
                        setResource(event.target.value);
                        setError(null);
                      }}
                    >
                      <option value="" disabled={Boolean(original?.resourceId)}>
                        {t(canListResources ? 'chooseResource' : 'noResourcePermission')}
                      </option>
                      {resourceId && !resourceOptions?.some(({ id }) => id === resourceId) ? (
                        <option value={resourceId} disabled>
                          {t(
                            resourceId === original?.resourceId && !resourceOptions
                              ? 'currentResource'
                              : 'unavailableResource',
                          )}
                        </option>
                      ) : null}
                      {resourceOptions?.map(({ id, name }) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </Field>
                ) : null}
                {inlineError('resourceInUse')}
                {showResource && canListResources && resources.isError
                  ? loadError(() => void resources.refetch())
                  : null}
                {branchId && serviceId && day ? (
                  <fieldset className="grid gap-1">
                    <legend className="text-sm font-medium">{t('time')}</legend>
                    {grid.isFetching ? (
                      <p role="status" className="text-sm text-ink-muted">
                        {detail('loadingAvailability')}
                      </p>
                    ) : null}
                    {grid.isError ? loadError(() => void grid.refetch()) : null}
                    {grid !== availability && availability.isError
                      ? loadError(() => void availability.refetch())
                      : null}
                    {!grid.isFetching && grid.isSuccess && !slots.some(({ free }) => free) ? (
                      <p role="status" className="text-sm text-ink-muted">
                        {!grid.data.reason
                          ? detail('noSlot')
                          : performerUserId &&
                              (grid.data.reason === 'no_performer' ||
                                grid.data.reason === 'no_shift' ||
                                grid.data.reason === 'fully_booked')
                            ? t(`noSlotReasonPerformer.${grid.data.reason}`)
                            : t(`noSlotReason.${grid.data.reason}`)}
                      </p>
                    ) : null}
                    <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                      {slots.map((slot) => {
                        const label = hour.format(new Date(slot.startsAt));
                        const selected = slot === selectedSlot && (slot.free || overlapAllowed);
                        return (
                          <Button
                            key={slot.startsAt}
                            className="px-1"
                            variant={selected ? 'default' : 'outline'}
                            disabled={
                              (!slot.free && !overlapAllowed) || grid.isFetching || grid.isError
                            }
                            aria-pressed={selected}
                            aria-label={
                              slot.free
                                ? undefined
                                : t(overlapAllowed ? 'overlap.busyTime' : 'busyTime', {
                                    time: label,
                                  })
                            }
                            onClick={() => {
                              pickTime(slot.startsAt);
                              setError(null);
                            }}
                          >
                            {label}
                          </Button>
                        );
                      })}
                    </div>
                    {exact ? (
                      <ExactTimeField
                        value={timeText}
                        onChange={(text) => {
                          setTimeText(text);
                          setStartsAt(parseExactStart(day, text) ?? '');
                          setError(null);
                        }}
                        errorId={exactBusy ? exactBusyId : undefined}
                        invalid={exactBusy}
                      />
                    ) : null}
                    {exactBusy ? (
                      <p id={exactBusyId} role="status" className="text-sm text-danger">
                        {t('exactTime.busy')}
                      </p>
                    ) : null}
                    {overlapAllowed && slots.some(({ free }) => !free) ? (
                      <p className="text-sm text-ink-muted">{t('overlap.hint')}</p>
                    ) : null}
                  </fieldset>
                ) : null}
              </>
            ) : (
              <p className="text-sm text-ink-muted">{t('pendingNoteOnly')}</p>
            )}
            <Field label={detail('internalNote')}>
              <textarea
                className={control}
                rows={3}
                maxLength={1000}
                value={internalNote}
                onChange={(event) => setNote(event.target.value)}
              />
            </Field>
            {showConfirm ? (
              <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  className="size-5 accent-brand"
                  checked={confirming}
                  onChange={(event) => setChecked(event.target.checked)}
                />
                {t('confirmNow')}
              </label>
            ) : null}
            {confirming && !performerUserId ? (
              <p role="status" className="text-sm text-ink-muted">
                {detail('performerRequired')}
              </p>
            ) : null}
            {confirming && resourceKind && canListResources && !resourceValid ? (
              <p role="status" className="text-sm text-ink-muted">
                {t('resourceRequired')}
              </p>
            ) : null}
          </fieldset>
          {error && error !== 'performerNotQualified' && error !== 'resourceInUse' ? (
            <Notice tone="danger" live>
              {detail(`errors.${error}`)}
            </Notice>
          ) : null}
          {latest ? (
            <Button variant="outline" onClick={applyLatest}>
              {t('reapply')}
            </Button>
          ) : null}
          {reloadFailed && original ? loadError(() => void loadLatest(original.id)) : null}
        </form>
      </Dialog>
      {asking ? (
        <OverlapOverrideDialog
          time={hour.format(new Date(startsAt))}
          pending={save.isPending}
          onConfirm={(code) => {
            setAsking(false);
            void send(code);
          }}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}
