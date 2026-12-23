'use client';

import {
  SERVICE_PACKAGE_ITEMS_MAX,
  servicePackageCreateSchema,
  servicePackageUpdateSchema,
} from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import {
  createBody,
  PACKAGE_CATALOG_KEY,
  packageDraft,
  packageErrorKey,
  updateBody,
  useCreatePackage,
  useUpdatePackage,
  type PackageDraft,
  type ServicePackageDto,
} from '@/lib/booking/package-catalog';
import { useServices } from '@/lib/booking/services';
import { PackageImageField } from './package-image-field';

const controlClass =
  'w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-danger';

export function PackageForm({
  pkg,
  open,
  onClose,
}: Readonly<{ pkg?: ServicePackageDto; open: boolean; onClose: () => void }>) {
  const t = useTranslations('settings.booking.packages.form');
  const packages = useTranslations('settings.booking.packages');
  const common = useTranslations('common');
  const booking = useTranslations('settings.booking');
  const { toast } = useToast();
  const client = useQueryClient();
  const services = useServices();
  const create = useCreatePackage();
  const update = useUpdatePackage();
  const [original, setOriginal] = useState(pkg);
  const [draft, setDraft] = useState(() => packageDraft(pkg));
  const [invalid, setInvalid] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<unknown>(null);
  const [reloading, setReloading] = useState(false);
  const id = useId();
  const pending = create.isPending || update.isPending || reloading;
  const errorKey = error ? packageErrorKey(error) : null;
  const servicesError = services.isError ? packageErrorKey(services.error) : null;
  const close = () => {
    if (!pending) onClose();
  };
  const props = (key: string) => ({
    id: `${id}-${key}`,
    'aria-invalid': !!invalid[key],
    'aria-describedby':
      [
        key === 'referencePriceVnd' ? `${id}-priceHint` : '',
        invalid[key] ? `${id}-${key}-error` : '',
      ]
        .filter(Boolean)
        .join(' ') || undefined,
  });
  const setItem = (index: number, patch: Partial<PackageDraft['items'][number]>) =>
    setDraft({
      ...draft,
      items: draft.items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    });
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const body = original ? updateBody(draft, original) : createBody(draft);
    if (body === null) {
      onClose();
      return;
    }
    setError(null);
    const parsed = original
      ? servicePackageUpdateSchema.safeParse(body)
      : servicePackageCreateSchema.safeParse(body);
    const issues: { path: PropertyKey[] }[] = parsed.success ? [] : [...parsed.error.issues];
    if (parsed.success && 'items' in body && body.items) {
      const activeIds = new Set(
        (services.data ?? []).filter((s) => s.status === 'active').map((s) => s.id),
      );
      body.items.forEach((item, index) => {
        if (!activeIds.has(item.serviceId)) issues.push({ path: ['items', index, 'serviceId'] });
      });
    }
    // The create schema reports a missing validity on no path, the update one not at all.
    if (draft.kind === 'time' && !draft.validDays?.trim()) issues.push({ path: ['validDays'] });
    if (issues.length) {
      const keys: Record<string, boolean> = {};
      for (const issue of issues) keys[issueKey(issue.path)] = true;
      setInvalid(keys);
      const first = issues.find((issue) => issue.path.length > 0) ?? issues[0]!;
      document.getElementById(`${id}-${issueKey(first.path)}`)?.focus();
      return;
    }
    setInvalid({});
    try {
      if (original) {
        await update.mutateAsync({ id: original.id, ...servicePackageUpdateSchema.parse(body) });
      } else {
        await create.mutateAsync(servicePackageCreateSchema.parse(body));
      }
      toast({ title: packages('saved') });
      onClose();
    } catch (cause) {
      setError(cause);
    }
  };
  const reload = async () => {
    if (pending) return;
    setReloading(true);
    try {
      await client.refetchQueries({ queryKey: PACKAGE_CATALOG_KEY }, { throwOnError: true });
      const latest = client
        .getQueryData<ServicePackageDto[]>(PACKAGE_CATALOG_KEY)
        ?.find((item) => item.id === original?.id);
      if (original && !latest) {
        onClose();
        return;
      }
      setOriginal(latest);
      setDraft(packageDraft(latest));
      setInvalid({});
      setError(null);
    } catch (cause) {
      setError(cause);
    } finally {
      setReloading(false);
    }
  };
  const fieldError = (key: string, message: string) =>
    invalid[key] ? <FormError id={`${id}-${key}-error`}>{message}</FormError> : null;
  const serviceOptions = (index: number) => {
    const own = draft.items[index]!.serviceId;
    const taken = new Set(draft.items.filter((_, i) => i !== index).map((item) => item.serviceId));
    return (services.data ?? []).filter(
      (service) => service.id === own || (service.status === 'active' && !taken.has(service.id)),
    );
  };
  return (
    <Dialog
      open={open}
      title={t(original ? 'editTitle' : 'addTitle')}
      className="max-w-2xl max-h-[90dvh] overflow-y-auto"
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
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-name`} className="text-sm font-medium">
              {t('name')}
            </label>
            <Input
              {...props('name')}
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
            {fieldError('name', t('nameInvalid'))}
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-description`} className="text-sm font-medium">
              {t('description')}
            </label>
            <textarea
              {...props('description')}
              rows={3}
              className={controlClass}
              value={draft.description}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            />
            {fieldError('description', t('descriptionInvalid'))}
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-kind`} className="text-sm font-medium">
              {t('kind')}
            </label>
            <select
              {...props('kind')}
              className={controlClass}
              value={draft.kind}
              disabled={!!original}
              onChange={(event) =>
                setDraft({ ...draft, kind: event.target.value === 'time' ? 'time' : 'sessions' })
              }
            >
              <option value="sessions">{t('kindSessions')}</option>
              <option value="time">{t('kindTime')}</option>
            </select>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-validDays`} className="text-sm font-medium">
              {t(draft.kind === 'time' ? 'validDays' : 'validDaysOptional')}
            </label>
            <Input
              {...props('validDays')}
              inputMode="numeric"
              value={draft.validDays}
              onChange={(event) => setDraft({ ...draft, validDays: event.target.value })}
            />
            {fieldError('validDays', t('validDaysInvalid'))}
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${id}-referencePriceVnd`} className="text-sm font-medium">
              {t('price')}
            </label>
            <Input
              {...props('referencePriceVnd')}
              inputMode="numeric"
              value={draft.price}
              onChange={(event) => setDraft({ ...draft, price: event.target.value })}
            />
            <p id={`${id}-priceHint`} className="text-sm text-ink-muted">
              {t('priceHint')}
            </p>
            {fieldError('referencePriceVnd', t('priceInvalid'))}
          </div>
          <fieldset
            id={`${id}-items`}
            tabIndex={-1}
            aria-invalid={!!invalid['items']}
            aria-describedby={invalid['items'] ? `${id}-items-error` : undefined}
            className="flex min-w-0 flex-col gap-3"
          >
            <legend className="text-sm font-medium">{t('items')}</legend>
            {draft.items.map((item, index) => (
              <div key={index} className="flex min-w-0 flex-col gap-2">
                <div className="flex min-w-0 flex-wrap items-end gap-2">
                  <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
                    <label
                      htmlFor={`${id}-items.${index}.serviceId`}
                      className="text-sm font-medium"
                    >
                      {t('service', { n: index + 1 })}
                    </label>
                    <select
                      {...props(`items.${index}.serviceId`)}
                      className={controlClass}
                      value={item.serviceId}
                      onChange={(event) => setItem(index, { serviceId: event.target.value })}
                    >
                      <option value="">{t('chooseService')}</option>
                      {serviceOptions(index).map((service) => (
                        <option key={service.id} value={service.id}>
                          {service.status === 'active'
                            ? service.name
                            : t('archivedService', { name: service.name })}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex w-28 flex-col gap-1">
                    <label
                      htmlFor={`${id}-items.${index}.sessionsIncluded`}
                      className="text-sm font-medium"
                    >
                      {t('sessions', { n: index + 1 })}
                    </label>
                    <Input
                      {...props(`items.${index}.sessionsIncluded`)}
                      type="number"
                      min={1}
                      max={100}
                      value={draft.kind === 'time' ? '' : item.sessions}
                      disabled={draft.kind === 'time'}
                      onChange={(event) => setItem(index, { sessions: event.target.value })}
                    />
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t('remove', { n: index + 1 })}
                    disabled={draft.items.length <= 1}
                    onClick={() =>
                      setDraft({ ...draft, items: draft.items.filter((_, i) => i !== index) })
                    }
                  >
                    {t('removeShort')}
                  </Button>
                </div>
                {fieldError(`items.${index}.serviceId`, t('serviceInvalid'))}
                {fieldError(`items.${index}.sessionsIncluded`, t('sessionsInvalid'))}
              </div>
            ))}
            {fieldError('items', t('itemsInvalid'))}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="outline"
                size="sm"
                disabled={draft.items.length >= SERVICE_PACKAGE_ITEMS_MAX}
                onClick={() =>
                  setDraft({ ...draft, items: [...draft.items, { serviceId: '', sessions: '1' }] })
                }
              >
                {t('addItem')}
              </Button>
              <span className="text-sm text-ink-muted">
                {t('count', { count: draft.items.length, max: SERVICE_PACKAGE_ITEMS_MAX })}
              </span>
            </div>
          </fieldset>
          {original ? (
            <PackageImageField
              pkg={original}
              disabled={pending}
              onChanged={setOriginal}
              onError={setError}
            />
          ) : (
            <p className="text-sm text-ink-muted">{packages('image.saveFirst')}</p>
          )}
        </fieldset>
        {servicesError ? (
          <FormError id={`${id}-services-error`}>{packages(`errors.${servicesError}`)}</FormError>
        ) : null}
        {errorKey ? (
          <FormError id={`${id}-server-error`}>{packages(`errors.${errorKey}`)}</FormError>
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

function issueKey(path: PropertyKey[]): string {
  if (path[0] === 'items' && path.length >= 3) return `items.${String(path[1])}.${String(path[2])}`;
  if (path[0] === 'items' && path.length === 2) return `items.${String(path[1])}.serviceId`;
  return String(path[0]);
}
