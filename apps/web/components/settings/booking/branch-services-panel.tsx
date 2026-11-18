'use client';

import { branchServiceUpsertSchema } from '@spamkt/shared';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { useBranchServices, usePutBranchService } from '@/lib/booking/branch-services';

type Item = components['schemas']['BranchServiceItemDto'];

export function BranchServicesPanel({ branchId }: Readonly<{ branchId: string }>) {
  const t = useTranslations('settings.booking.branchServices');
  const booking = useTranslations('settings.booking');
  const list = useBranchServices(branchId);

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent>
        {list.isPending ? (
          <div role="status" aria-label={t('loading')}>
            <Skeleton className="h-32" />
          </div>
        ) : list.isError ? (
          <Notice tone="danger" live>
            <div className="flex flex-col items-start gap-2">
              <p>{booking(`errors.${bookingErrorKey(list.error)}`)}</p>
              <Button
                variant="outline"
                size="sm"
                aria-label={t('retryLabel')}
                disabled={list.isFetching}
                onClick={() => void list.refetch()}
              >
                {booking('retry')}
              </Button>
            </div>
          </Notice>
        ) : list.data.length === 0 ? (
          <EmptyState as="h3" title={t('title')} description={t('empty')} />
        ) : (
          <ul className="flex min-w-0 flex-col gap-3">
            {list.data.map((item) => (
              <li
                key={item.service.id + branchId}
                className="min-w-0 rounded-control border border-line p-3"
              >
                <BranchServiceRow branchId={branchId} item={item} />
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

// The number control exposes malformed input as an empty value with badInput set.
// Keep it distinct from an intentionally empty override and let the shared schema reject it.
function readOverride(input: HTMLInputElement | null) {
  if (input?.validity.badInput) return Number.NaN;
  return !input || input.value === '' ? null : input.valueAsNumber;
}

function BranchServiceRow({ branchId, item }: Readonly<{ branchId: string; item: Item }>) {
  const t = useTranslations('settings.booking.branchServices');
  const booking = useTranslations('settings.booking');
  const { toast } = useToast();
  const mutation = usePutBranchService(branchId);
  const id = useId();
  const durationRef = useRef<HTMLInputElement>(null);
  const cleanupRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<{ enabled?: boolean; duration?: string; cleanup?: string }>(
    {},
  );
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const enabled = draft.enabled ?? item.enabled;
  const errorKey = mutation.isError ? bookingErrorKey(mutation.error) : null;
  const fields = [
    { label: 'duration', key: 'durationMinutes', ref: durationRef },
    { label: 'cleanup', key: 'cleanupMinutes', ref: cleanupRef },
  ] as const;

  const save = async (clear: boolean) => {
    if (mutation.isPending) return;
    mutation.reset();
    const parsed = branchServiceUpsertSchema.safeParse({
      enabled,
      durationMinutes: clear ? null : readOverride(durationRef.current),
      cleanupMinutes: clear ? null : readOverride(cleanupRef.current),
    });
    if (!parsed.success) {
      const invalidFields = parsed.error.issues.map((issue) => String(issue.path[0]));
      setInvalid(invalidFields);
      fields.find(({ key }) => invalidFields.includes(key))?.ref.current?.focus();
      return;
    }
    setInvalid([]);
    try {
      await mutation.mutateAsync({ serviceId: item.service.id, ...parsed.data });
      setDraft({});
      toast({ title: booking('saved') });
    } catch {
      // The mutation exposes the server error inline.
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void save(false);
  };

  return (
    <form
      noValidate
      onSubmit={submit}
      aria-labelledby={`${id}-name`}
      aria-busy={mutation.isPending}
    >
      <fieldset disabled={mutation.isPending} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${id}-name`} className="min-w-0 font-medium break-words">
            {item.service.name}
          </h3>
          <Button
            role="switch"
            aria-checked={enabled}
            variant="outline"
            className="group"
            onClick={() => setDraft({ ...draft, enabled: !enabled })}
          >
            <span
              aria-hidden="true"
              className="flex h-5 w-9 items-center rounded-full border border-ink-muted bg-surface p-0.5 group-aria-checked:border-brand group-aria-checked:bg-brand"
            >
              <span className="size-3.5 rounded-full bg-ink-muted group-aria-checked:translate-x-4 group-aria-checked:bg-surface-raised" />
            </span>
            {t('enabled')}
          </Button>
        </div>
        {!enabled ? <p className="text-sm text-ink-muted">{t('disabledNote')}</p> : null}
        <div className="flex flex-wrap gap-3">
          {fields.map(({ label, key, ref }) => {
            const fieldId = `${id}-${key}`;
            const isInvalid = invalid.includes(key);
            return (
              <div key={key} className="flex min-w-0 flex-1 basis-32 flex-col gap-1">
                <label htmlFor={fieldId} className="text-sm font-medium">
                  {t(label)}
                </label>
                <Input
                  id={fieldId}
                  ref={ref}
                  type="number"
                  value={draft[label] ?? item[key]?.toString() ?? ''}
                  placeholder={t('spaValue', { value: item.service[key] })}
                  aria-invalid={isInvalid}
                  aria-describedby={isInvalid ? `${fieldId}-error` : undefined}
                  onChange={(event) => {
                    setDraft({ ...draft, [label]: event.target.value });
                    setInvalid((previous) => previous.filter((field) => field !== key));
                  }}
                />
                {isInvalid ? (
                  <FormError id={`${fieldId}-error`}>{booking('errors.invalid')}</FormError>
                ) : null}
              </div>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" aria-describedby={errorKey ? `${id}-error` : undefined}>
            {t('save')}
          </Button>
          <Button
            variant="outline"
            aria-describedby={errorKey ? `${id}-error` : undefined}
            onClick={() => void save(true)}
          >
            {t('clear')}
          </Button>
        </div>
      </fieldset>
      {errorKey ? <FormError id={`${id}-error`}>{booking(`errors.${errorKey}`)}</FormError> : null}
    </form>
  );
}
