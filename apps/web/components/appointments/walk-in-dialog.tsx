'use client';
// S30-03c; invariant 2: "Khách đến, dùng dịch vụ". Labels and hints are display only, the server
// decides every rule. Mounted only while open: one opened dialog is one idempotency key.
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { SelectField } from '@/components/billing/billing-dialog';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { customerLabel } from '@/lib/appointments/customer-label';
import { formatHHmm } from '@/lib/appointments/exact-time';
import { todayInVietnam } from '@/lib/appointments/model';
import {
  useAppointmentAvailability,
  useAppointmentResources,
  useAppointmentServices,
} from '@/lib/appointments/queries';
import {
  buildWalkInBody,
  useWalkIn,
  walkInBranches,
  walkInErrorKey,
  walkInLines,
  type WalkInBody,
  type WalkInErrorKey,
  type WalkInPreset,
} from '@/lib/appointments/walk-in';
import { can, type Me } from '@/lib/auth/use-me';
import { useCustomerPackages } from '@/lib/packages/queries';
import { CustomerPicker } from './customer-picker';
import { OverlapOverrideDialog } from './overlap-override-dialog';
import { WalkInPackageLines } from './walk-in-package-lines';

export type WalkInCustomer = { id: string; name: string | null };

const REFUSAL_KEYS = {
  OUTSIDE_OPENING_HOURS: 'outsideHours',
  PERFORMER_OFF_SHIFT: 'offShift',
  SLOT_TAKEN: 'slotTaken',
  PERFORMER_NOT_QUALIFIED: 'performerNotQualified',
} as const;
/** The chosen line may be gone: the user picks again from the refetched list. */
const CHOOSE_AGAIN: ReadonlySet<WalkInErrorKey> = new Set([
  'notFound',
  'packageNotActive',
  'packageExhausted',
  'packageBranch',
  'portalDisabled',
]);

function ReadOnlyField({ label, value }: Readonly<{ label: string; value: string }>) {
  return (
    <label className="grid min-w-0 gap-1">
      <span className="text-sm font-medium">{label}</span>
      <Input readOnly value={value} />
    </label>
  );
}

export function WalkInDialog({
  me,
  customer: given,
  preset,
  onDone,
  onUnknown,
  onClose,
}: Readonly<{
  me: Me;
  customer?: WalkInCustomer;
  /** Opened right after a sale: the sale branch and the lines just sold. */
  preset?: WalkInPreset;
  onDone?: () => void;
  /** A send with no usable answer: it may have been stored under this dialog's key. */
  onUnknown?: () => void;
  onClose: () => void;
}>) {
  const t = useTranslations('appointments.walkIn');
  const form = useTranslations('appointments.form');
  const unnamed = useTranslations('appointments')('unnamedCustomer');
  const common = useTranslations('common');
  const { toast } = useToast();
  const walkIn = useWalkIn();
  const sending = useRef(false);
  const branches = walkInBranches(me);
  const [key] = useState(() => crypto.randomUUID());
  const [picked, setPicked] = useState<WalkInCustomer | null>(null);
  const [branch, setBranch] = useState(() => {
    if (preset && branches.some(({ id }) => id === preset.branchId)) return preset.branchId;
    return branches.length === 1 ? branches[0]!.id : '';
  });
  // With several lines the user picks one.
  const [choice, setChoice] = useState<string | null>(() =>
    preset?.itemIds.length === 1 ? preset.itemIds[0]! : null,
  );
  const [service, setService] = useState('');
  const [performer, setPerformer] = useState('');
  const [resource, setResource] = useState('');
  const [error, setError] = useState<WalkInErrorKey | null>(null);
  /** The body of a send with no usable answer: only this same body may be sent again. */
  const [frozen, setFrozen] = useState<WalkInBody | null>(null);
  const [asking, setAsking] = useState<{ body: WalkInBody; time: string } | null>(null);

  const customer = given ?? picked;
  const branchId = branches.some(({ id }) => id === branch) ? branch : '';
  const services = useAppointmentServices(branchId);
  const offered = services.data?.filter(({ enabled }) => enabled) ?? [];

  const canPackage = can(me, 'customer.package');
  const showPackages = canPackage && customer !== null && branchId !== '';
  const packages = useCustomerPackages(customer?.id ?? '', { enabled: showPackages });
  const packagesHidden = packages.error instanceof ApiError && packages.error.status === 403;
  const lines =
    showPackages && packages.complete && services.isSuccess
      ? walkInLines(
          packages.data?.pages.flatMap((page) => page.items) ?? [],
          branchId,
          new Set(offered.map((item) => item.service.id)),
        )
      : null;
  const usable = lines?.filter(({ blocked }) => blocked === null);
  const line = usable?.find(({ itemId }) => itemId === choice);
  // Never fall back to "no package" after a sale: completing it would charge another package.
  const withoutPackage = !preset && (!canPackage || packages.isError || usable?.length === 0);
  /** An item id, `'none'`, or null while the user still has to choose. */
  const chosen = withoutPackage || (usable && choice === 'none') ? 'none' : (line?.itemId ?? null);

  const wantedServiceId = line ? line.serviceId : chosen === 'none' ? service : '';
  const selected = offered.find((item) => item.service.id === wantedServiceId)?.service;
  const serviceId = selected?.id ?? '';
  const availability = useAppointmentAvailability(
    { branchId, serviceId, date: todayInVietnam(), includeNow: 'true' },
    true,
  );
  const now = availability.data?.now;
  const performers = now
    ? now.performers.map(({ userId, name, free, overlappable }) => ({
        id: userId,
        label: t(free ? 'free' : overlappable ? 'busy' : 'unavailable', { name }),
        disabled: !free && !overlappable,
      }))
    : (availability.data?.performers ?? []).map(({ userId, name }) => ({
        id: userId,
        label: name,
        disabled: false,
      }));
  const settings = me.permissions['booking.settings'];
  const showRooms = Boolean(
    selected?.resourceKind && (settings?.all || settings?.branchIds.includes(branchId)),
  );
  const resources = useAppointmentResources(branchId, showRooms);
  const rooms = showRooms
    ? (resources.data?.items ?? []).filter(
        ({ kind, status }) => kind === selected?.resourceKind && status === 'active',
      )
    : [];
  // Only what the selects can show is sent, never an option a refetch removed.
  const performerUserId = performers.some(({ id }) => id === performer) ? performer : '';
  const resourceId = rooms.some(({ id }) => id === resource) ? resource : '';

  const reason = availability.data?.reason;
  const refusal =
    now?.refusal && !performerUserId && !resourceId
      ? reason === 'no_resource' || reason === 'no_doctor' || reason === 'no_performer'
        ? form(`noSlotReason.${reason}`)
        : t(`errors.${REFUSAL_KEYS[now.refusal]}`)
      : null;
  const errorText = error ? t(`errors.${error}`) : null;
  const pending = walkIn.isPending;
  const ready = Boolean(customer && branchId && chosen && serviceId) && !pending;

  const resetPeople = () => {
    setPerformer('');
    setResource('');
    setError(null);
  };
  const resetChoice = () => {
    setChoice(null);
    setService('');
    resetPeople();
  };
  const close = () => {
    if (!sending.current && !pending) onClose();
  };

  const fail = (code: WalkInErrorKey, body: WalkInBody) => {
    setFrozen(code === 'unknown' ? body : null);
    if (code === 'unknown') onUnknown?.();
    if (code === 'forbidden') {
      toast({ title: t('errors.forbidden'), kind: 'error' });
      onClose();
      return;
    }
    if (
      code === 'slotTaken' &&
      !body.overrideOverlap &&
      availability.data?.overlapOverrideAllowed === true
    ) {
      setAsking({ body, time: formatHHmm(new Date().toISOString()) });
      return;
    }
    setError(code);
    if (CHOOSE_AGAIN.has(code)) setChoice(null);
  };
  // useWalkIn refetches the availability and the packages after every send, failed ones included.
  const send = (body: WalkInBody) => {
    if (!customer || sending.current) return;
    sending.current = true;
    setError(null);
    walkIn.mutate(
      { customerId: customer.id, key, body },
      {
        onSuccess: () => {
          toast({ title: t(body.finish === 'start' ? 'started' : 'completed') });
          onDone?.();
          onClose();
        },
        onError: (cause) => fail(walkInErrorKey(cause), body),
        onSettled: () => {
          sending.current = false;
        },
      },
    );
  };
  const submit = (finish: WalkInBody['finish']) => {
    if (!ready) return;
    const itemId = line?.itemId ?? '';
    send(buildWalkInBody({ branchId, serviceId, itemId, performerUserId, resourceId, finish }));
  };

  const loadError = (text: string, retry: () => void) => (
    <Notice tone="danger" live>
      {text}{' '}
      <Button variant="ghost" onClick={retry}>
        {form('retry')}
      </Button>
    </Notice>
  );

  return (
    <>
      <Dialog
        open
        title={t('title')}
        onOpenChange={(open) => !open && close()}
        className="max-w-xl"
        dismissible={!pending}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" disabled={pending} onClick={close}>
              {common('cancel')}
            </Button>
            {frozen ? (
              <Button disabled={pending} onClick={() => send(frozen)}>
                {t('resend')}
              </Button>
            ) : (
              <>
                <Button variant="outline" disabled={!ready} onClick={() => submit('start')}>
                  {t('start')}
                </Button>
                <Button disabled={!ready} onClick={() => submit('complete')}>
                  {t('complete')}
                </Button>
              </>
            )}
          </>
        }
      >
        {preset ? <Notice tone="info">{t('sold')}</Notice> : null}
        <fieldset
          disabled={pending || frozen !== null}
          aria-busy={pending}
          className="grid min-w-0 gap-3"
        >
          {given ? (
            <ReadOnlyField label={form('customer')} value={customerLabel(given.name, unnamed)} />
          ) : (
            <CustomerPicker
              me={me}
              value={picked}
              onChange={(next) => {
                setPicked(next);
                resetChoice();
              }}
            />
          )}
          <SelectField
            label={form('branch')}
            value={branchId}
            onChange={(event) => {
              setBranch(event.target.value);
              resetChoice();
            }}
          >
            <option value="">{form('chooseBranch')}</option>
            {branches.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </SelectField>
          {services.isError ? loadError(form('loadError'), () => void services.refetch()) : null}
          {showPackages && !packagesHidden ? (
            packages.isError ? (
              loadError(t('lines.loadError'), () => void packages.refetch())
            ) : lines ? (
              <WalkInPackageLines
                lines={lines}
                value={chosen}
                disabled={false}
                onChange={(value) => {
                  setChoice(value);
                  if (value !== 'none') setService('');
                  resetPeople();
                }}
              />
            ) : services.isError ? null : (
              <p role="status" className="text-sm text-ink-muted">
                {t('lines.loading')}
              </p>
            )
          ) : null}
          {line ? <ReadOnlyField label={form('service')} value={line.serviceName} /> : null}
          {branchId && chosen === 'none' ? (
            <SelectField
              label={form('service')}
              value={serviceId}
              disabled={!services.data}
              onChange={(event) => {
                setService(event.target.value);
                resetPeople();
              }}
            >
              <option value="">
                {form(
                  services.isPending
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
            </SelectField>
          ) : null}
          {serviceId ? (
            <SelectField
              label={t('performer')}
              value={performerUserId}
              onChange={(event) => {
                setPerformer(event.target.value);
                setError(null);
              }}
            >
              <option value="">{t('anyPerformer')}</option>
              {performers.map(({ id, label, disabled }) => (
                <option key={id} value={id} disabled={disabled}>
                  {label}
                </option>
              ))}
            </SelectField>
          ) : null}
          {showRooms ? (
            <SelectField
              label={t('resource')}
              value={resourceId}
              onChange={(event) => {
                setResource(event.target.value);
                setError(null);
              }}
            >
              <option value="">{t('anyResource')}</option>
              {rooms.map(({ id, name }) => (
                <option key={id} value={id}>
                  {now ? t(now.freeResourceIds.includes(id) ? 'free' : 'busy', { name }) : name}
                </option>
              ))}
            </SelectField>
          ) : null}
          {availability.isFetching ? (
            <p role="status" className="text-sm text-ink-muted">
              {t('checking')}
            </p>
          ) : null}
          {availability.isError
            ? loadError(form('loadError'), () => void availability.refetch())
            : null}
          {showRooms && resources.isError
            ? loadError(form('loadError'), () => void resources.refetch())
            : null}
          <p className="text-sm text-ink-muted">{t('startsNow')}</p>
        </fieldset>
        {refusal && refusal !== errorText ? <Notice tone="warning">{refusal}</Notice> : null}
        {errorText ? (
          <Notice tone="danger" live>
            {errorText}
          </Notice>
        ) : null}
      </Dialog>
      {asking ? (
        <OverlapOverrideDialog
          time={asking.time}
          pending={pending}
          onConfirm={(code) => {
            setAsking(null);
            send({ ...asking.body, overrideOverlap: true, overrideReasonCode: code });
          }}
          onClose={() => {
            setAsking(null);
            setError('slotTaken');
          }}
        />
      ) : null}
    </>
  );
}
