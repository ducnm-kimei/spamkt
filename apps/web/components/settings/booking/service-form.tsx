'use client';

import {
  BOOKING_RESOURCE_KIND_CODES,
  serviceCreateSchema,
  serviceUpdateSchema,
} from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { EntityImageField, imageLabels } from '@/components/ui/entity-image-field';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import {
  createBody,
  serviceDraft,
  SERVICES_KEY,
  updateBody,
  useCreateService,
  useRemoveServiceImage,
  useUpdateService,
  useUploadServiceImage,
} from '@/lib/booking/services';

type Service = components['schemas']['BookingServiceDto'];
const controls = [
  ['name', 'name', 'text'],
  ['category', 'category', 'text'],
  ['duration', 'durationMinutes', 'number'],
  ['cleanup', 'cleanupMinutes', 'number'],
  ['price', 'priceVnd', 'text'],
  ['sortOrder', 'sortOrder', 'number'],
] as const;
const controlClass =
  'w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-danger';

export function ServiceForm({
  service,
  open,
  onClose,
}: Readonly<{
  service?: Service;
  open: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('settings.booking.services.form');
  const services = useTranslations('settings.booking.services');
  const imageT = useTranslations('settings.booking.services.image');
  const booking = useTranslations('settings.booking');
  const common = useTranslations('common');
  const { toast } = useToast();
  const client = useQueryClient();
  const create = useCreateService();
  const update = useUpdateService();
  const uploadImage = useUploadServiceImage();
  const removeImage = useRemoveServiceImage();
  const [original, setOriginal] = useState(service);
  const [draft, setDraft] = useState(() => serviceDraft(service));
  const [invalid, setInvalid] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<unknown>(null);
  const [reloading, setReloading] = useState(false);
  const id = useId();
  const pending =
    create.isPending ||
    update.isPending ||
    uploadImage.isPending ||
    removeImage.isPending ||
    reloading;
  const errorKey = error ? bookingErrorKey(error) : null;
  const close = () => {
    if (!pending) onClose();
  };
  const props = (key: string) => ({
    id: `${id}-${key}`,
    'aria-invalid': !!invalid[key],
    'aria-describedby':
      [key === 'priceVnd' ? `${id}-priceHint` : '', invalid[key] ? `${id}-${key}-error` : '']
        .filter(Boolean)
        .join(' ') || undefined,
  });
  const field = (key: string, label: string, children: ReactNode) => (
    <div key={key} className="flex min-w-0 flex-col gap-1">
      <label htmlFor={`${id}-${key}`} className="text-sm font-medium">
        {label}
      </label>
      {children}
      {key === 'priceVnd' ? (
        <p id={`${id}-priceHint`} className="text-sm text-ink-muted">
          {t('priceHint')}
        </p>
      ) : null}
      {invalid[key] ? (
        <FormError id={`${id}-${key}-error`}>{booking('errors.invalid')}</FormError>
      ) : null}
    </div>
  );
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const body = original ? updateBody(draft, original) : createBody(draft);
    if (body === null) {
      onClose();
      return;
    }
    const parsed = original
      ? serviceUpdateSchema.safeParse(body)
      : serviceCreateSchema.safeParse(body);
    setError(null);
    if (!parsed.success) {
      setInvalid(
        Object.fromEntries(parsed.error.issues.map((issue) => [String(issue.path[0]), true])),
      );
      document.getElementById(`${id}-${String(parsed.error.issues[0]?.path[0])}`)?.focus();
      return;
    }
    setInvalid({});
    try {
      if (original)
        await update.mutateAsync({ id: original.id, ...serviceUpdateSchema.parse(body) });
      else await create.mutateAsync(serviceCreateSchema.parse(body));
      toast({ title: booking('saved') });
      onClose();
    } catch (cause) {
      setError(cause);
    }
  };
  const reload = async () => {
    if (pending) return;
    setReloading(true);
    try {
      await client.refetchQueries({ queryKey: SERVICES_KEY }, { throwOnError: true });
      const latest = client
        .getQueryData<Service[]>(SERVICES_KEY)
        ?.find((item) => item.id === original?.id);
      if (original && !latest) {
        onClose();
        return;
      }
      setOriginal(latest);
      setDraft(serviceDraft(latest));
      setInvalid({});
      setError(null);
    } catch (cause) {
      setError(cause);
    } finally {
      setReloading(false);
    }
  };
  return (
    <Dialog
      open={open}
      title={t(original ? 'editTitle' : 'addTitle')}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      footer={
        <>
          <Button variant="outline" disabled={pending} onClick={close}>
            {common('cancel')}
          </Button>
          <Button type="submit" form={`${id}-form`} disabled={pending}>
            {t('submit')}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        noValidate
        onSubmit={(event) => void submit(event)}
        className="flex min-w-0 flex-col gap-3"
        aria-busy={pending}
      >
        <fieldset disabled={pending} className="flex min-w-0 flex-col gap-3">
          {controls.map(([key, apiKey, type]) =>
            field(
              apiKey,
              t(key),
              <Input
                {...props(apiKey)}
                type={type}
                step={key === 'duration' ? 5 : undefined}
                inputMode={key === 'price' ? 'numeric' : undefined}
                value={draft[key]}
                onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
              />,
            ),
          )}
          {field(
            'description',
            t('description'),
            <textarea
              {...props('description')}
              rows={3}
              className={controlClass}
              value={draft.description}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            />,
          )}
          <div className="flex min-h-11 items-center gap-2">
            <input
              {...props('requiresDoctor')}
              type="checkbox"
              className="size-6 accent-brand"
              checked={draft.requiresDoctor}
              onChange={(event) => setDraft({ ...draft, requiresDoctor: event.target.checked })}
            />
            <label htmlFor={`${id}-requiresDoctor`} className="py-2 text-sm font-medium">
              {t('requiresDoctor')}
            </label>
          </div>
          {field(
            'resourceKind',
            t('resourceKind'),
            <select
              {...props('resourceKind')}
              className={controlClass}
              value={draft.resourceKind}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  resourceKind: event.target.value as typeof draft.resourceKind,
                })
              }
            >
              <option value="">{services('kind.none')}</option>
              {BOOKING_RESOURCE_KIND_CODES.map((kind) => (
                <option key={kind} value={kind}>
                  {services(`kind.${kind}`)}
                </option>
              ))}
            </select>,
          )}
        </fieldset>
        {original ? (
          <EntityImageField
            name={original.name}
            imageUrl={original.imageUrl}
            hasImage={original.hasImage}
            disabled={pending}
            labels={imageLabels(imageT)}
            upload={(file) =>
              uploadImage.mutateAsync({ id: original.id, file, version: original.version })
            }
            remove={() => removeImage.mutateAsync({ id: original.id, version: original.version })}
            describeError={(cause) => ({
              message: booking(`errors.${bookingErrorKey(cause)}`),
              conflict: bookingErrorKey(cause) === 'conflict',
            })}
            onChanged={setOriginal}
            onError={setError}
          />
        ) : (
          <p className="text-sm text-ink-muted">{imageT('saveFirst')}</p>
        )}
        {errorKey ? (
          <FormError id={`${id}-server-error`}>{booking(`errors.${errorKey}`)}</FormError>
        ) : null}
        {errorKey === 'conflict' ? (
          <Button variant="outline" disabled={pending} onClick={() => void reload()}>
            {booking('reload')}
          </Button>
        ) : null}
      </form>
    </Dialog>
  );
}
