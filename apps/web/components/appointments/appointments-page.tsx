'use client';

import { CalendarDays, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs } from '@/components/ui/tabs';
import { can, type Me } from '@/lib/auth/use-me';
import {
  dayRange,
  parseDate,
  parseTab,
  weekRange,
  type Appointment,
  type AppointmentTab,
} from '@/lib/appointments/model';
import {
  useAppointments,
  useAppointmentsRealtime,
  usePendingAppointmentCount,
  usePendingAppointments,
} from '@/lib/appointments/queries';
import { DaySchedule, PendingSchedule, WeekSchedule } from './schedule-views';
import { AppointmentSheet } from './appointment-sheet';
import { AppointmentForm } from './appointment-form';
import { WalkInButton } from './walk-in-button';
import { WalkInDialog } from './walk-in-dialog';
import type { AppointmentDetail } from '@/lib/appointments/detail';

const todayInVietnam = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

function dateAtOffset(value: string, offset: number) {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function AppointmentsPage({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('appointments');
  const router = useRouter();
  const search = useSearchParams();
  const rawTab = search.get('tab');
  const appointmentId = search.get('id');
  const [form, setForm] = useState<'create' | AppointmentDetail | null>(null);
  const [walkingIn, setWalkingIn] = useState(false);
  const edit = form !== 'create' && form?.id === appointmentId ? form : null;
  const canApprove = can(me, 'appointment.approve');
  const tab = parseTab(search.get('tab'), canApprove);
  const date = parseDate(search.get('date'), todayInVietnam());
  const range = tab === 'tuan' ? weekRange(date) : dayRange(date);
  const list = useAppointments(range, tab !== 'cho-duyet');
  const pending = usePendingAppointments(tab === 'cho-duyet');
  const count = usePendingAppointmentCount(canApprove);
  useAppointmentsRealtime();
  const active = tab === 'cho-duyet' ? pending : list;
  const items = (active.data?.items ?? []) as Appointment[];

  const updateUrl = (next: { tab?: AppointmentTab; date?: string }) => {
    const params = new URLSearchParams(search.toString());
    if (next.tab) params.set('tab', next.tab);
    if (next.date) params.set('date', next.date);
    router.replace(`/lich-hen?${params.toString()}`, { scroll: false });
  };
  const closeSheet = () => {
    const params = new URLSearchParams(search.toString());
    params.delete('id');
    router.replace(`/lich-hen${params.size ? `?${params.toString()}` : ''}`, { scroll: false });
  };
  useEffect(() => {
    if (rawTab !== 'cho-duyet' || canApprove) return;
    const params = new URLSearchParams(search.toString());
    params.set('tab', 'ngay');
    router.replace(`/lich-hen?${params.toString()}`, { scroll: false });
  }, [canApprove, rawTab, router, search]);
  const shiftDate = (delta: number) => updateUrl({ date: dateAtOffset(date, delta) });
  const titleDate = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(`${date}T12:00:00+07:00`));

  return (
    <div className="flex flex-col gap-5">
      <PageHeading
        title={t('title')}
        actions={
          can(me, 'appointment.create') ? (
            <>
              {tab === 'ngay' ? <WalkInButton me={me} onOpen={() => setWalkingIn(true)} /> : null}
              <Button onClick={() => setForm('create')}>
                <Plus aria-hidden="true" />
                {t('create')}
              </Button>
            </>
          ) : null
        }
      />
      <div className="flex flex-col gap-3 border-b border-line sm:flex-row sm:items-end sm:justify-between">
        <Tabs
          label={t('tabs.label')}
          value={tab}
          onChange={(value) => updateUrl({ tab: value as AppointmentTab })}
          items={[
            { value: 'ngay', label: t('tabs.day'), panelId: 'appointment-panel' },
            { value: 'tuan', label: t('tabs.week'), panelId: 'appointment-panel' },
            ...(canApprove
              ? [
                  {
                    value: 'cho-duyet',
                    label: t('tabs.pending', { count: count.data?.count ?? 0 }),
                    panelId: 'appointment-panel',
                  },
                ]
              : []),
          ]}
        />
        <div className="mb-2 flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            aria-label={t('date.previous')}
            onClick={() => shiftDate(tab === 'tuan' ? -7 : -1)}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <label className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium sm:flex-none">
            <CalendarDays aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
            <span className="sr-only">{t('date.label')}</span>
            <span className="hidden sm:inline">{titleDate}</span>
            <input
              aria-label={t('date.label')}
              className="h-11 min-w-0 rounded-control border border-line bg-surface-raised px-2 text-base text-ink sm:hidden"
              type="date"
              value={date}
              onChange={(event) => updateUrl({ date: event.target.value })}
            />
          </label>
          <input
            aria-label={t('date.label')}
            className="hidden h-11 rounded-control border border-line bg-surface-raised px-2 text-sm text-ink sm:block"
            type="date"
            value={date}
            onChange={(event) => updateUrl({ date: event.target.value })}
          />
          <Button
            variant="ghost"
            aria-label={t('date.next')}
            onClick={() => shiftDate(tab === 'tuan' ? 7 : 1)}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </div>
      <section
        id="appointment-panel"
        role="tabpanel"
        aria-label={
          tab === 'ngay'
            ? t('tabs.day')
            : tab === 'tuan'
              ? t('tabs.week')
              : t('tabs.pending', { count: count.data?.count ?? 0 })
        }
      >
        {active.data && tab === 'tuan' && active.data.truncated ? (
          <div className="mb-3">
            <Notice tone="warning">{t('truncated')}</Notice>
          </div>
        ) : null}
        {active.isPending ? (
          <div role="status" className="flex flex-col gap-3">
            <span className="sr-only">{t('loading')}</span>
            <Skeleton className="h-14" />
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
        ) : null}
        {active.isError ? (
          <Notice tone="danger" live>
            <p className="font-medium">{t('loadError')}</p>
            <Button variant="outline" className="mt-2" onClick={() => void active.refetch()}>
              {t('retry')}
            </Button>
          </Notice>
        ) : null}
        {active.data && items.length === 0 && tab === 'tuan' ? (
          <EmptyState as="h2" title={t('empty.week')} description={t('empty.week')} />
        ) : null}
        {active.data && tab === 'ngay' ? (
          <DaySchedule items={items} detailQuery={search.toString()} />
        ) : null}
        {active.data && tab === 'tuan' && items.length > 0 ? (
          <WeekSchedule
            items={items}
            date={date}
            detailQuery={search.toString()}
            onSelectDay={(selected) => updateUrl({ tab: 'ngay', date: selected })}
          />
        ) : null}
        {active.data && tab === 'cho-duyet' ? (
          <PendingSchedule items={items} detailQuery={search.toString()} />
        ) : null}
      </section>
      {appointmentId && form !== 'create' && !edit ? (
        <AppointmentSheet
          key={appointmentId}
          id={appointmentId}
          branches={me.branches}
          onClose={closeSheet}
          onEdit={setForm}
        />
      ) : null}
      {/* Not gated by the tab: unmounting loses the key needed to resend an uncertain write. */}
      {walkingIn ? (
        <WalkInDialog
          me={me}
          onDone={() => updateUrl({ tab: 'ngay', date: todayInVietnam() })}
          onClose={() => setWalkingIn(false)}
        />
      ) : null}
      {form === 'create' || edit ? (
        <AppointmentForm
          key={edit?.id ?? 'create'}
          me={me}
          date={date}
          appointment={edit ?? undefined}
          onClose={() => setForm(null)}
          onAccessLost={() => {
            setForm(null);
            if (edit) closeSheet();
          }}
        />
      ) : null}
    </div>
  );
}
