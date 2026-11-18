'use client';

import {
  BOOKING_RESOURCE_KIND_CODES,
  BOOKING_RESOURCE_MAX_PER_BRANCH,
  resourceCreateSchema,
  resourceUpdateSchema,
} from '@spamkt/shared';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { useCreateResource, useResources, useUpdateResource } from '@/lib/booking/resources';
type Resource = components['schemas']['BookingResourceDto'];
export function ResourcesPanel({ branchId }: Readonly<{ branchId: string }>) {
  const t = useTranslations('settings.booking.resources');
  const booking = useTranslations('settings.booking');
  const list = useResources(branchId);
  const [adding, setAdding] = useState(false);
  const resources = list.data ?? [];
  const activeCount = resources.filter((resource) => resource.status === 'active').length;
  const atLimit = activeCount >= BOOKING_RESOURCE_MAX_PER_BRANCH;
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!list.data || atLimit} onClick={() => setAdding(true)}>
            {t('add')}
          </Button>
          {atLimit ? (
            <p className="text-sm text-ink-muted">
              {t('limit', { max: BOOKING_RESOURCE_MAX_PER_BRANCH })}
            </p>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        {list.isPending ? (
          <Skeleton role="status" aria-label={t('loading')} className="h-32" />
        ) : null}
        {list.isError ? (
          <Notice tone="danger" live>
            <>
              <p>{booking(`errors.${bookingErrorKey(list.error)}`)}</p>
              <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                {booking('retry')}
              </Button>
            </>
          </Notice>
        ) : null}
        {list.data?.length === 0 ? (
          <EmptyState as="h3" title={t('title')} description={t('empty')} />
        ) : null}
        <ul className="flex min-w-0 flex-col gap-3">
          {resources.map((resource) => (
            <li key={resource.id} className="min-w-0 rounded-control border border-line p-3">
              <ResourceItem
                branchId={branchId}
                resource={resource}
                onReload={() => void list.refetch()}
              />
            </li>
          ))}
        </ul>
        {adding ? <ResourceForm branchId={branchId} onClose={() => setAdding(false)} /> : null}
      </CardContent>
    </Card>
  );
}
function ResourceItem({
  branchId,
  resource,
  onReload,
}: Readonly<{
  branchId: string;
  resource: Resource;
  onReload: () => void;
}>) {
  const t = useTranslations('settings.booking.resources');
  const booking = useTranslations('settings.booking');
  const update = useUpdateResource(branchId);
  const [asking, setAsking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const error = update.isError ? update.error : formError;
  const errorKey = error ? bookingErrorKey(error) : null;
  const errorId = useId();
  const startEdit = () => {
    update.reset();
    setFormError(null);
    setEditing(true);
  };
  const reload = () => {
    onReload();
    update.reset();
    setFormError(null);
  };
  const changeStatus = async () => {
    if (update.isPending) return;
    const status = resource.status === 'active' ? 'archived' : 'active';
    try {
      await update.mutateAsync({ resourceId: resource.id, version: resource.version, status });
      setAsking(false);
      setFormError(null);
    } catch {
      setAsking(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-2">
          <h3 className="break-words font-medium">{resource.name}</h3>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-ink-muted">{t(`kind.${resource.kind}`)}</span>
            <Badge tone={resource.status === 'active' ? 'success' : 'neutral'}>
              {t(`status.${resource.status}`)}
            </Badge>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={update.isPending} onClick={startEdit}>
            {t('edit')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={update.isPending}
            aria-describedby={errorKey ? errorId : undefined}
            onClick={() => (resource.status === 'active' ? setAsking(true) : void changeStatus())}
          >
            {t(resource.status === 'active' ? 'archive' : 'restore')}
          </Button>
        </div>
      </div>
      {errorKey ? (
        <Notice tone="danger" live>
          <p id={errorId}>
            {errorKey === 'inUse' ? (
              <>
                <span>{t('inUseNamed', { name: resource.name })}</span>
                <span>{booking(`errors.${errorKey}`)}</span>
              </>
            ) : (
              booking(`errors.${errorKey}`)
            )}
          </p>
          {errorKey === 'conflict' ? (
            <Button variant="outline" size="sm" onClick={reload}>
              {booking('reload')}
            </Button>
          ) : null}
        </Notice>
      ) : null}
      <ConfirmDialog
        open={asking}
        title={t('archiveTitle')}
        body={t('archiveBody')}
        confirmLabel={t('archive')}
        pending={update.isPending}
        onConfirm={() => void changeStatus()}
        onClose={() => setAsking(false)}
      />
      {editing ? (
        <ResourceForm
          branchId={branchId}
          resource={resource}
          onClose={() => setEditing(false)}
          onReload={onReload}
          onInUse={setFormError}
        />
      ) : null}
    </div>
  );
}
function ResourceForm({
  branchId,
  resource,
  onClose,
  onReload,
  onInUse,
}: Readonly<{
  branchId: string;
  resource?: Resource;
  onClose: () => void;
  onReload?: () => void;
  onInUse?: (error: unknown) => void;
}>) {
  const t = useTranslations('settings.booking.resources');
  const booking = useTranslations('settings.booking');
  const common = useTranslations('common');
  const create = useCreateResource(branchId);
  const update = useUpdateResource(branchId);
  const [invalid, setInvalid] = useState({ name: false, kind: false });
  const [error, setError] = useState<unknown>(null);
  const id = useId();
  const pending = create.isPending || update.isPending;
  const errorKey = error ? bookingErrorKey(error) : null;
  const reload = () => {
    onReload?.();
    setError(null);
    onClose();
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const fields = new FormData(event.currentTarget);
    const draft = {
      name: String(fields.get('name') ?? ''),
      kind: String(fields.get('kind') ?? '') as Resource['kind'] | '',
    };
    const body = resource
      ? {
          version: resource.version,
          ...(draft.name !== resource.name ? { name: draft.name } : {}),
          ...(draft.kind !== resource.kind ? { kind: draft.kind } : {}),
        }
      : draft;
    if (resource && Object.keys(body).length === 1) {
      onClose();
      return;
    }
    const parsed = resource
      ? resourceUpdateSchema.safeParse(body)
      : resourceCreateSchema.safeParse(body);
    setError(null);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => String(issue.path[0]));
      setInvalid({ name: issues.includes('name'), kind: issues.includes('kind') });
      document.getElementById(`${id}-${issues[0]}`)?.focus();
      return;
    }
    setInvalid({ name: false, kind: false });
    try {
      if (resource) {
        await update.mutateAsync({ resourceId: resource.id, ...resourceUpdateSchema.parse(body) });
      } else {
        const { name: validName, kind: validKind } = resourceCreateSchema.parse(body);
        await create.mutateAsync({ name: validName, kind: validKind });
      }
      onClose();
    } catch (cause) {
      if (bookingErrorKey(cause) === 'inUse' && resource) {
        onInUse?.(cause);
        onClose();
      } else {
        setError(cause);
      }
    }
  };
  return (
    <Dialog
      open
      title={t(resource ? 'edit' : 'add')}
      onOpenChange={(open) => !open && !pending && onClose()}
    >
      <form
        noValidate
        onSubmit={(event) => void submit(event)}
        className="flex min-w-0 flex-col gap-3"
        aria-busy={pending}
      >
        <fieldset disabled={pending} className="flex min-w-0 flex-col gap-3">
          <label htmlFor={`${id}-name`} className="flex min-w-0 flex-col gap-1 text-sm font-medium">
            {t('name')}
            <Input
              id={`${id}-name`}
              name="name"
              aria-invalid={invalid.name}
              aria-describedby={invalid.name ? `${id}-invalid` : undefined}
              defaultValue={resource?.name ?? ''}
            />
          </label>
          <label htmlFor={`${id}-kind`} className="flex min-w-0 flex-col gap-1 text-sm font-medium">
            {t('kindLabel')}
            <select
              id={`${id}-kind`}
              name="kind"
              aria-invalid={invalid.kind}
              aria-describedby={invalid.kind ? `${id}-invalid` : undefined}
              defaultValue={resource?.kind ?? ''}
              className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-danger"
            >
              <option value="">—</option>
              {BOOKING_RESOURCE_KIND_CODES.map((value) => (
                <option key={value} value={value}>
                  {t(`kind.${value}`)}
                </option>
              ))}
            </select>
          </label>
        </fieldset>
        {invalid.name || invalid.kind ? (
          <FormError id={`${id}-invalid`}>{booking('errors.invalid')}</FormError>
        ) : null}
        {errorKey ? (
          <FormError id={`${id}-server-error`}>{booking(`errors.${errorKey}`)}</FormError>
        ) : null}
        {errorKey === 'conflict' ? (
          <Button type="button" variant="outline" disabled={pending} onClick={reload}>
            {booking('reload')}
          </Button>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
            {common('cancel')}
          </Button>
          <Button type="submit" disabled={pending}>
            {booking('services.form.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
