'use client';

import {
  BOOKING_RESOURCE_KIND_CODES,
  BOOKING_RESOURCE_MAX_PER_BRANCH,
  resourceBulkSchema,
} from '@spamkt/shared';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { useBulkResources, useResources } from '@/lib/booking/resources';

type Kind = (typeof BOOKING_RESOURCE_KIND_CODES)[number];
type BulkBody = components['schemas']['SetBookingResourceCountsBodyDto'];

export function ResourceCountsCard({
  branchId,
  showTitle = true,
}: Readonly<{ branchId: string; showTitle?: boolean }>) {
  const t = useTranslations('settings.booking.resources');
  const booking = useTranslations('settings.booking');
  const list = useResources(branchId);
  const bulk = useBulkResources(branchId);
  const id = useId();
  // Untouched fields follow refetches; only edited fields need local state.
  const [draft, setDraft] = useState<Partial<Record<Kind, string>>>({});
  const [confirmation, setConfirmation] = useState<BulkBody | null>(null);
  const current = { room: 0, bed: 0, machine: 0 };
  for (const resource of list.data ?? []) {
    if (resource.status === 'active') current[resource.kind] += 1;
  }
  const counts = { ...current };
  const changes: BulkBody['counts'] = {};
  for (const kind of BOOKING_RESOURCE_KIND_CODES) {
    const raw = draft[kind] ?? String(current[kind]);
    counts[kind] = raw === '' ? Number.NaN : Number(raw);
    if (counts[kind] !== current[kind]) changes[kind] = counts[kind];
  }
  const parsed = resourceBulkSchema.safeParse({ counts });
  const total = Object.values(counts).reduce(
    (sum, count) => sum + (Number.isFinite(count) ? count : 0),
    0,
  );
  const overLimit = total > BOOKING_RESOURCE_MAX_PER_BRANCH;
  const valid = parsed.success && !overLimit;
  const canSave =
    !!list.data &&
    !list.isError &&
    !list.isFetching &&
    !bulk.isPending &&
    valid &&
    Object.keys(changes).length > 0;
  const error = bulk.isError ? bulk.error : list.isError ? list.error : null;

  const save = async (body: BulkBody) => {
    if (!canSave) return;
    try {
      await bulk.mutateAsync(body);
      setDraft({});
    } catch {
      // The mutation error is announced below; keep the draft for another attempt.
    } finally {
      setConfirmation(null);
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave || confirmation) return;
    const body = { counts: changes };
    if (BOOKING_RESOURCE_KIND_CODES.some((kind) => counts[kind] < current[kind])) {
      setConfirmation(body);
    } else {
      void save(body);
    }
  };

  return (
    <Card>
      {showTitle ? (
        <CardHeader>
          <CardTitle as="h2">{t('counts.title')}</CardTitle>
        </CardHeader>
      ) : null}
      <CardContent className="flex min-w-0 flex-col gap-4">
        {list.isPending ? (
          <Skeleton role="status" aria-label={t('loading')} className="h-32" />
        ) : null}
        {error ? (
          <Notice tone="danger" live>
            {booking(`errors.${bookingErrorKey(error)}`)}
            {list.isError ? (
              <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                {booking('retry')}
              </Button>
            ) : null}
          </Notice>
        ) : null}
        {list.data ? (
          <form
            noValidate
            onSubmit={submit}
            aria-busy={bulk.isPending}
            className="flex flex-col gap-4"
          >
            <fieldset
              disabled={bulk.isPending || !!confirmation}
              className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-3"
            >
              {BOOKING_RESOURCE_KIND_CODES.map((kind) => {
                const invalid =
                  overLimit ||
                  (!parsed.success && parsed.error.issues.some((issue) => issue.path[1] === kind));
                return (
                  <label
                    key={kind}
                    htmlFor={`${id}-${kind}`}
                    className="flex min-w-0 flex-col gap-1 text-sm font-medium"
                  >
                    {t(`counts.${kind}`)}
                    <Input
                      id={`${id}-${kind}`}
                      name={kind}
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={BOOKING_RESOURCE_MAX_PER_BRANCH}
                      step={1}
                      value={draft[kind] ?? String(current[kind])}
                      aria-invalid={invalid}
                      aria-describedby={invalid ? `${id}-invalid` : undefined}
                      onChange={(event) => {
                        const value = event.target.value;
                        bulk.reset();
                        setDraft((previous) => {
                          const next = { ...previous, [kind]: value };
                          if (value === String(current[kind])) delete next[kind];
                          return next;
                        });
                      }}
                    />
                  </label>
                );
              })}
            </fieldset>
            <p className="text-sm text-ink-muted">
              {t('counts.total', { n: total, max: BOOKING_RESOURCE_MAX_PER_BRANCH })}
            </p>
            {!valid ? (
              <Notice tone="danger" live>
                <p id={`${id}-invalid`}>
                  {t('counts.invalid', { max: BOOKING_RESOURCE_MAX_PER_BRANCH })}
                </p>
              </Notice>
            ) : null}
            <Button type="submit" disabled={!canSave} className="self-start">
              {t('counts.save')}
            </Button>
          </form>
        ) : null}
        {bulk.isSuccess ? (
          <Notice tone="success" live>
            {t('counts.saved')}
          </Notice>
        ) : null}
        <ConfirmDialog
          open={!!confirmation}
          title={t('counts.shrinkTitle')}
          body={t('counts.shrinkBody')}
          confirmLabel={t('counts.save')}
          pending={bulk.isPending}
          onConfirm={() => {
            if (confirmation) void save(confirmation);
          }}
          onClose={() => !bulk.isPending && setConfirmation(null)}
        />
      </CardContent>
    </Card>
  );
}
