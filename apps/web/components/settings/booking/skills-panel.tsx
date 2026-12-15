'use client';

import { staffSkillsPutSchema } from '@spamkt/shared';
import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { useBranchServices } from '@/lib/booking/branch-services';
import {
  EMPTY_SKILLS_FILTER,
  matchesStaff,
  nextSkillDraft,
  usePutStaffSkills,
  useStaffSkills,
  type SkillDraft,
  type SkillsFilter,
  type Staff,
} from '@/lib/booking/skills';
import { HighlightedText, SkillsFilterBar } from './skills-filter';

type Service = components['schemas']['BookingServiceDto'];

export function SkillsPanel({
  branchId,
  showTitle = true,
}: Readonly<{ branchId: string; showTitle?: boolean }>) {
  const t = useTranslations('settings.booking.skills');
  const booking = useTranslations('settings.booking');
  const staff = useStaffSkills(branchId);
  const services = useBranchServices(branchId);
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState<SkillsFilter>(EMPTY_SKILLS_FILTER);
  const activeServices = useMemo(
    () => (services.data ?? []).map((s) => s.service).filter((s) => s.status === 'active'),
    [services.data],
  );
  const reload = async () => {
    const results = await Promise.all([staff.refetch(), services.refetch()]);
    if (results.every((result) => result.isSuccess)) setRevision((n) => n + 1);
  };
  const error = staff.error ?? services.error;
  return (
    <Card>
      {showTitle ? (
        <CardHeader>
          <CardTitle as="h2">{t('title')}</CardTitle>
        </CardHeader>
      ) : null}
      <CardContent className="flex min-w-0 flex-col gap-4">
        <p className="text-sm text-ink-muted">{t('hint')}</p>
        {staff.isError || services.isError ? (
          <Notice tone="danger" live>
            <p>{booking(`errors.${bookingErrorKey(error)}`)}</p>
            <Button
              variant="outline"
              disabled={staff.isFetching || services.isFetching}
              onClick={() => void reload()}
            >
              {booking('retry')}
            </Button>
          </Notice>
        ) : staff.isPending || services.isPending ? (
          <div role="status" aria-label={t('loading')}>
            <Skeleton className="h-32" />
          </div>
        ) : staff.data.length === 0 ? (
          <p className="py-6 text-sm text-ink-muted">{t('empty')}</p>
        ) : (
          <StaffGrid
            branchId={branchId}
            staff={staff.data}
            services={activeServices}
            filter={filter}
            onFilterChange={setFilter}
            revision={revision}
            reload={reload}
          />
        )}
      </CardContent>
    </Card>
  );
}

function StaffGrid({
  branchId,
  staff,
  services,
  filter,
  onFilterChange,
  revision,
  reload,
}: Readonly<{
  branchId: string;
  staff: Staff[];
  services: Service[];
  filter: SkillsFilter;
  onFilterChange: (filter: SkillsFilter) => void;
  revision: number;
  reload: () => Promise<void>;
}>) {
  const t = useTranslations('settings.booking.skills');
  const shown = new Set(
    staff.filter((person) => matchesStaff(person, services, filter)).map((person) => person.userId),
  );
  const query = filter.query.trim();
  return (
    <>
      <SkillsFilterBar filter={filter} onChange={onFilterChange} count={shown.size} />
      <ul className="grid min-w-0 grid-cols-1 items-start gap-3 lg:grid-cols-2">
        {staff.map((person) => (
          <li
            key={`${revision}-${person.userId}`}
            hidden={!shown.has(person.userId)}
            className="@container min-w-0 rounded-control border border-line p-3"
          >
            <SkillForm
              branchId={branchId}
              person={person}
              services={services}
              query={query}
              reload={reload}
            />
          </li>
        ))}
      </ul>
      {shown.size === 0 ? (
        <EmptyState as="h3" title={t('noMatch.title')} description={t('noMatch.description')} />
      ) : null}
    </>
  );
}

function SkillForm({
  branchId,
  person,
  services,
  query,
  reload,
}: Readonly<{
  branchId: string;
  person: Staff;
  services: Service[];
  query: string;
  reload: () => Promise<void>;
}>) {
  const t = useTranslations('settings.booking.skills');
  const booking = useTranslations('settings.booking');
  const mutation = usePutStaffSkills(branchId);
  const { toast } = useToast();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<SkillDraft>(() => ({
    isDoctor: person.isDoctor,
    status: person.status ?? 'active',
    serviceIds: person.serviceIds,
  }));
  const [invalid, setInvalid] = useState(false);
  const errorKey = mutation.isError
    ? mutation.error instanceof ApiError && mutation.error.status === 404
      ? 'gone'
      : bookingErrorKey(mutation.error)
    : null;
  const update = (patch: Partial<SkillDraft>) => {
    setDraft((old) => nextSkillDraft(old, patch, services));
    setInvalid(false);
    mutation.reset();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (mutation.isPending) return;
    mutation.reset();
    const normalized = nextSkillDraft(draft, {}, services);
    const parsed = staffSkillsPutSchema.safeParse({
      ...normalized,
      serviceIds: services.filter((s) => normalized.serviceIds.includes(s.id)).map((s) => s.id),
    });
    setInvalid(!parsed.success);
    if (!parsed.success) {
      form.current?.querySelector<HTMLElement>('input')?.focus();
      return;
    }
    try {
      const saved = await mutation.mutateAsync({ userId: person.userId, ...parsed.data });
      setDraft({ isDoctor: saved.isDoctor, status: saved.status, serviceIds: saved.serviceIds });
      toast({ title: booking('saved') });
    } catch {
      // The mutation exposes the server error inline.
    }
  };
  const invalidProps = {
    'aria-invalid': invalid,
    'aria-describedby': invalid ? `${id}-error` : undefined,
  };
  const selected = services.filter((s) => draft.serviceIds.includes(s.id)).length;
  return (
    <form
      ref={form}
      noValidate
      aria-labelledby={`${id}-name`}
      aria-busy={mutation.isPending}
      onSubmit={(event) => void submit(event)}
    >
      <fieldset disabled={mutation.isPending} className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 id={`${id}-name`} className="min-w-0 font-medium break-words">
            <HighlightedText text={person.displayName} query={query} />
          </h3>
          {draft.isDoctor ? <Badge tone="brand">{t('doctor')}</Badge> : null}
          <Badge tone={draft.status === 'active' ? 'success' : 'neutral'}>
            {t(draft.status === 'active' ? 'statusActive' : 'statusInactive')}
          </Badge>
          {services.length > 0 ? (
            <span className="text-sm text-ink-muted">
              {t('serviceCount', { selected, total: services.length })}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor={`${id}-doctor`} className="flex min-h-11 items-center gap-2">
            <input
              id={`${id}-doctor`}
              type="checkbox"
              className="size-5 accent-brand"
              checked={draft.isDoctor}
              {...invalidProps}
              onChange={(event) => update({ isDoctor: event.target.checked })}
            />
            {t('doctor')}
          </label>
          <Button
            role="switch"
            aria-checked={draft.status === 'active'}
            variant="outline"
            className="group"
            onClick={() => update({ status: draft.status === 'active' ? 'inactive' : 'active' })}
          >
            <span
              aria-hidden="true"
              className="flex h-5 w-9 items-center rounded-full border border-ink-muted bg-surface p-0.5 group-aria-checked:border-brand group-aria-checked:bg-brand"
            >
              <span className="size-3.5 rounded-full bg-ink-muted group-aria-checked:translate-x-4 group-aria-checked:bg-surface-raised" />
            </span>
            {t('accepting')}
          </Button>
        </div>
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="text-sm font-medium">{t('services')}</legend>
          {services.length === 0 ? (
            <EmptyState as="h4" title={t('services')} description={booking('services.empty')} />
          ) : null}
          <div className="grid min-w-0 grid-cols-1 gap-x-3 @sm:grid-cols-2">
            {services.map((service) => {
              const disabled = service.requiresDoctor && !draft.isDoctor;
              const controlId = `${id}-${service.id}`;
              return (
                <div key={service.id} className="flex min-w-0 flex-wrap items-center gap-x-3">
                  <label
                    htmlFor={controlId}
                    className="flex min-h-11 min-w-0 items-center gap-2 break-words"
                  >
                    <input
                      id={controlId}
                      type="checkbox"
                      className="size-5 shrink-0 accent-brand"
                      checked={draft.serviceIds.includes(service.id)}
                      disabled={disabled}
                      {...invalidProps}
                      aria-describedby={
                        disabled ? `${controlId}-hint` : invalidProps['aria-describedby']
                      }
                      onChange={(event) =>
                        update({
                          serviceIds: event.target.checked
                            ? [...draft.serviceIds, service.id]
                            : draft.serviceIds.filter((s) => s !== service.id),
                        })
                      }
                    />
                    <HighlightedText text={service.name} query={query} />
                  </label>
                  {disabled ? (
                    <span id={`${controlId}-hint`} className="text-sm text-ink-muted">
                      {t('doctorOnly')}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </fieldset>
        <div className="sticky bottom-(--app-bottom-offset) z-10 -mx-3 -mb-3 border-t border-line bg-surface-raised px-3 py-2">
          <Button
            type="submit"
            className="self-start"
            aria-describedby={invalid || errorKey ? `${id}-error` : undefined}
          >
            {t('save')}
          </Button>
        </div>
      </fieldset>
      {invalid || errorKey ? (
        <Notice tone="danger" live>
          <FormError id={`${id}-error`}>
            {booking(`errors.${invalid ? 'invalid' : errorKey!}`)}
          </FormError>
          {errorKey === 'notEligible' ? (
            <Button variant="outline" onClick={() => void reload()}>
              {booking('reload')}
            </Button>
          ) : null}
        </Notice>
      ) : null}
    </form>
  );
}
