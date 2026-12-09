'use client';
import {
  BOOKING_OPENING_INTERVALS_PER_DAY,
  BOOKING_SLOT_STEPS,
  branchBookingSettingsPutSchema,
} from '@spamkt/shared';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { bookingErrorKey } from '@/lib/booking/access';
import * as hours from '@/lib/booking/hours';
import { ClosuresEditor, HoursAction, HoursInput } from './closures-editor';

export function HoursPanel({
  branchId,
  showTitle = true,
}: Readonly<{ branchId: string; showTitle?: boolean }>) {
  const t = useTranslations('settings.booking.hours');
  const booking = useTranslations('settings.booking');
  const query = hours.useBranchHours(branchId);
  const [revision, setRevision] = useState(0);
  const reload = async () => {
    const result = await query.refetch();
    if (result.isSuccess) setRevision((n) => n + 1);
  };
  return (
    <Card>
      {showTitle ? (
        <CardHeader>
          <CardTitle as="h2">{t('title')}</CardTitle>
        </CardHeader>
      ) : null}
      <CardContent>
        {query.isPending ? (
          <div role="status" aria-label={t('loading')}>
            <Skeleton className="h-32" />
          </div>
        ) : query.isError ? (
          <Notice tone="danger" live>
            <p>{booking(`errors.${bookingErrorKey(query.error)}`)}</p>
            <HoursAction
              label={booking('retry')}
              aria-label={t('retryLabel')}
              disabled={query.isFetching}
              onClick={() => void reload()}
            />
          </Notice>
        ) : (
          <HoursForm key={revision} data={query.data} reload={reload} />
        )}
      </CardContent>
    </Card>
  );
}
function HoursForm({ data, reload }: Readonly<{ data: hours.Hours; reload: () => Promise<void> }>) {
  const t = useTranslations('settings.booking.hours');
  const booking = useTranslations('settings.booking');
  const mutation = hours.usePutBranchHours(data.branchId);
  const { toast } = useToast();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(() => ({
    ...data,
    days: hours.toDayDrafts(data.openingHours),
  }));
  const [validation, setValidation] = useState<{ fields: string[]; message: string } | null>(null);
  const invalid = (field: string) => validation?.fields.includes(field) ?? false;
  const invalidProps = (field: string) => ({
    'aria-invalid': invalid(field),
    'aria-describedby': invalid(field) ? `${id}-error` : undefined,
  });
  const update = (patch: Partial<hours.HoursDraft>) => {
    setDraft((old) => ({ ...old, ...patch }));
    setValidation(null);
  };
  const updateDay = (index: number, patch: Partial<hours.DayDraft>) =>
    update({ days: draft.days.map((day, i) => (i === index ? { ...day, ...patch } : day)) });
  const serverError = mutation.isError ? bookingErrorKey(mutation.error) : null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (mutation.isPending) return;
    mutation.reset();
    const body = hours.buildPutBody(draft.version, draft);
    const parsed = branchBookingSettingsPutSchema.safeParse(body);
    if (!parsed.success) {
      const { path } = parsed.error.issues[0]!;
      let message = booking('errors.invalid');
      if (!path.length) message = t('errors.lead');
      if (path[0] === 'openingHours')
        message = t(path.length > 1 ? 'errors.order' : 'errors.overlap');
      const fields = parsed.error.issues.flatMap(({ path }) =>
        path.length ? [String(path[0])] : ['minLeadMinutes', 'maxAdvanceDays'],
      );
      setValidation({ fields, message });
      requestAnimationFrame(() =>
        form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }
    setValidation(null);
    try {
      const { slotStepMinutes } = draft;
      const saved = await mutation.mutateAsync({ ...parsed.data, slotStepMinutes });
      setDraft({ ...saved, days: hours.toDayDrafts(saved.openingHours) });
      toast({ title: booking('saved') });
    } catch {
      /* The mutation exposes the server error inline. */
    }
  };
  return (
    <form
      ref={form}
      noValidate
      onSubmit={(event) => void submit(event)}
      aria-label={t('title')}
      className="flex min-w-0 flex-col gap-4"
      aria-busy={mutation.isPending}
    >
      {validation || serverError ? (
        <Notice tone="danger" live>
          <p id={`${id}-error`}>{validation?.message ?? booking(`errors.${serverError!}`)}</p>
          {serverError === 'conflict' ? (
            <HoursAction label={booking('reload')} onClick={() => void reload()} />
          ) : null}
        </Notice>
      ) : null}
      {data.version === 0 && data.openingHours.length === 0 ? <Notice>{t('unset')}</Notice> : null}
      <fieldset disabled={mutation.isPending} className="flex min-w-0 flex-col gap-4">
        {draft.days.map((day, index) => {
          const name = t(`days.${index}`);
          const dayId = `${id}-day-${index}`;
          const hasSecond = day.ranges.length >= BOOKING_OPENING_INTERVALS_PER_DAY;
          const changeRanges = () =>
            updateDay(index, {
              ranges: hasSecond
                ? day.ranges.slice(0, 1)
                : [...day.ranges, { ...hours.DEFAULT_RANGE }],
            });
          const changeRange = (n: number, key: 'opensAt' | 'closesAt', value: string) =>
            updateDay(index, {
              ranges: day.ranges.map((r, i) => (i === n ? { ...r, [key]: value } : r)),
            });
          const toggle = () =>
            updateDay(index, {
              open: !day.open,
              ranges: day.ranges.length ? day.ranges : [{ ...hours.DEFAULT_RANGE }],
            });
          return (
            <fieldset
              key={index}
              className="flex min-w-0 flex-wrap items-center gap-3 rounded-control border border-line p-3"
            >
              <legend className="px-1 font-medium">{name}</legend>
              <label htmlFor={dayId} className="flex min-h-11 items-center gap-2">
                <input
                  id={dayId}
                  type="checkbox"
                  className="size-5 accent-brand"
                  checked={day.open}
                  aria-label={`${t('open')} ${name}`}
                  onChange={toggle}
                />
                {day.open ? t('open') : t('closed')}
              </label>
              {(day.open ? day.ranges : []).map((range, n) => (
                <div key={n} className="flex min-w-0 flex-wrap items-end gap-2">
                  {(['opensAt', 'closesAt'] as const).map((key) => (
                    <HoursInput
                      key={key}
                      label={`${name} ${n + 1} ${t(key === 'opensAt' ? 'opens' : 'closes')}`}
                      type="time"
                      value={range[key]}
                      {...invalidProps('openingHours')}
                      onValueChange={(value) => changeRange(n, key, value)}
                    />
                  ))}
                </div>
              ))}
              {day.open ? (
                <HoursAction
                  label={`${t(hasSecond ? 'removeRange' : 'addRange')} ${name}`}
                  onClick={changeRanges}
                />
              ) : null}
            </fieldset>
          );
        })}
        <div className="flex min-w-0 flex-wrap gap-3">
          {(['minLeadMinutes', 'maxAdvanceDays', 'slotStepMinutes'] as const).map((key, index) => (
            <HoursInput
              key={key}
              label={t((['lead', 'advance', 'step'] as const)[index]!)}
              {...invalidProps(key)}
              type="number"
              value={Number.isNaN(draft[key]) ? '' : draft[key]}
              options={key === 'slotStepMinutes' ? BOOKING_SLOT_STEPS : undefined}
              onValueChange={(value) => update({ [key]: Number.parseFloat(value) })}
            />
          ))}
        </div>
        <ClosuresEditor
          value={draft.closures}
          invalid={invalid('closures')}
          onChange={(closures) => update({ closures })}
        />
        <Button type="submit" className="self-start">
          {t('save')}
        </Button>
      </fieldset>
    </form>
  );
}
