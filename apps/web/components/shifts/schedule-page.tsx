'use client';

import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs } from '@/components/ui/tabs';
import { dayRange, parseDate, weekRange, type Appointment } from '@/lib/appointments/model';
import { useAppointments } from '@/lib/appointments/queries';
import { can, type Me } from '@/lib/auth/use-me';
import {
  activeTimeOff,
  filterRoster,
  mobileEntries,
  mondayOf,
  parseRosterRole,
  pickWeekDay,
  visibleAppointment,
  weekDates,
  type Performer,
  type RosterRole,
  type WeekPick,
} from '@/lib/shifts/grid';
import {
  useBranchShifts,
  useBranchTimeOff,
  useScheduleRealtime,
  viewBranches,
} from '@/lib/shifts/queries';
import { AssignShiftDialog, type AssignCell } from './assign-shift-dialog';
import { BulkAssignShiftDialog } from './bulk-assign-shift-dialog';
import { DayPicker, dayLongLabel } from './day-picker';
import { ScheduleMoveProvider } from './move-appointment-dialog';
import { DayGrid, WeekGrid } from './schedule-grid';
import { ScheduleList } from './schedule-list';
import { WeekActions } from './week-actions';

type ScheduleTab = 'ngay' | 'tuan' | 'nguoi';
const TABS: readonly ScheduleTab[] = ['ngay', 'tuan', 'nguoi'];
const PANEL_ID = 'schedule-panel';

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

const selectClass =
  'h-11 min-w-0 rounded-control border border-line bg-surface-raised px-2 text-sm text-ink';

export function SchedulePage({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('schedule');
  const router = useRouter();
  const search = useSearchParams();
  const rawTab = search.get('tab');
  const tab: ScheduleTab = TABS.find((value) => value === rawTab) ?? 'ngay';
  const date = parseDate(search.get('date'), todayInVietnam());
  const role = parseRosterRole(search.get('vai'));
  const branches = viewBranches(me);
  const branchId = branches.find((b) => b.id === search.get('branch'))?.id ?? branches[0]?.id ?? '';
  const monday = mondayOf(date);
  const weekEnd = dateAtOffset(monday, 6);
  const range = tab === 'ngay' ? { from: date, to: date } : { from: monday, to: weekEnd };
  const canAppointments = can(me, 'appointment.view');
  // Display only: the API enforces shift.manage; a 403 hides the actions until the page reloads.
  const [revoked, setRevoked] = useState(false);
  const [pick, setPick] = useState<WeekPick | null>(null);
  const [assignCell, setAssignCell] = useState<AssignCell | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const canManage = can(me, 'shift.manage') && !revoked;
  const weekDays = weekDates(monday);
  const selectedDay = pickWeekDay(weekDays, pick, date);

  const shifts = useBranchShifts(branchId, range);
  const timeOff = useBranchTimeOff(branchId, range);
  const appointments = useAppointments(
    tab === 'ngay' ? dayRange(date) : weekRange(date),
    canAppointments && Boolean(branchId),
  );
  useScheduleRealtime();

  const sourceAppts = ((appointments.data?.items ?? []) as Appointment[]).filter(
    (a) => a.branchId === branchId && visibleAppointment(a),
  );
  const roster = filterRoster(shifts.data?.performers ?? [], role);
  const segments = shifts.data?.items ?? [];
  const offItems = activeTimeOff(timeOff.data?.items ?? []);
  const appts = role === 'nhan-vien-khac' ? [] : sourceAppts;
  const userId =
    roster.find((p) => p.userId === search.get('user'))?.userId ?? roster[0]?.userId ?? '';

  const nameOf = (id: string) => roster.find((p) => p.userId === id)?.displayName ?? '';
  const bulkDefaults = (): { dates: string[]; userIds: string[] | null } => {
    if (tab === 'ngay')
      return { dates: [date], userIds: role === 'tat-ca' ? null : roster.map((p) => p.userId) };
    if (tab === 'tuan') return { dates: weekDays, userIds: null };
    return { dates: weekDays, userIds: userId ? [userId] : [] };
  };
  const onAssign = canManage ? setAssignCell : undefined;

  const href = (next: {
    tab?: ScheduleTab;
    date?: string;
    branch?: string;
    user?: string;
    vai?: RosterRole;
  }) => {
    const params = new URLSearchParams(search.toString());
    for (const [key, value] of Object.entries(next)) if (value) params.set(key, value);
    return `/lich-lam-viec?${params.toString()}`;
  };
  const update = (next: Parameters<typeof href>[0]) =>
    router.replace(href(next), { scroll: false });
  const shiftDate = (delta: number) =>
    update({ date: dateAtOffset(tab === 'tuan' ? selectedDay : date, delta) });
  const titleDate = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(`${date}T12:00:00+07:00`));

  const unassignedName = t('unassigned');
  const hasUnassigned =
    role !== 'nhan-vien-khac' && tab === 'ngay' && appts.some((a) => a.performerUserId === null);
  // An appointment whose performer is not in the roster still gets a column rather than vanishing.
  const extra = new Map<string, Performer>();
  for (const a of appts)
    if (
      role !== 'nhan-vien-khac' &&
      a.performerUserId &&
      !(shifts.data?.performers ?? []).some((p) => p.userId === a.performerUserId)
    )
      extra.set(a.performerUserId, {
        userId: a.performerUserId,
        displayName: a.performerName ?? t('performerFallback'),
        isDoctor: false,
        isPerformer: true,
      });
  const people = [...roster, ...extra.values()];
  const performers = people.filter((p) => p.isPerformer);
  // Staff keep their grid shifts, but only service performers can receive an appointment move.
  const moveShifts = segments.filter((s) => performers.some((p) => p.userId === s.userId));
  const filteredEmpty = (shifts.data?.performers ?? []).length > 0 && roster.length === 0;
  // A manager still gets the grid when it is empty: that is where the first shifts are assigned.
  const empty =
    segments.length === 0 &&
    offItems.length === 0 &&
    appts.length === 0 &&
    !(canManage && roster.length > 0);
  const weekList = weekDays.map((day) => ({
    day,
    people: mobileEntries(people, segments, offItems, appts, day, unassignedName).filter(
      (p) => tab !== 'nguoi' || p.userId === userId,
    ),
  }));
  const selectedList = weekList.find((d) => d.day === selectedDay)?.people ?? [];

  const body = () => {
    if (shifts.isPending) {
      return (
        <div role="status" className="flex flex-col gap-3">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-14" />
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      );
    }
    if (shifts.isError)
      return (
        <Notice tone="danger" live>
          <p className="font-medium">{t('loadError')}</p>
          <Button variant="outline" className="mt-2" onClick={() => void shifts.refetch()}>
            {t('retry')}
          </Button>
        </Notice>
      );
    if (filteredEmpty)
      return (
        <EmptyState as="h2" title={t('roleFilter.empty')} description={t('roleFilter.empty')} />
      );
    if (empty)
      return (
        <EmptyState
          as="h2"
          title={tab === 'ngay' ? t('empty.day') : t('empty.week')}
          description={tab === 'ngay' ? t('empty.day') : t('empty.week')}
        />
      );
    if (tab === 'ngay')
      return (
        <>
          <DayGrid
            date={date}
            roster={people}
            shifts={segments}
            timeOff={offItems}
            appts={appts}
            unassignedName={hasUnassigned ? unassignedName : null}
            onAssign={onAssign}
          />
          <div className="lg:hidden">
            <ScheduleList people={weekList.find((d) => d.day === date)?.people ?? []} />
          </div>
        </>
      );
    if (tab === 'tuan')
      return (
        <>
          <WeekGrid
            monday={monday}
            roster={people}
            shifts={segments}
            timeOff={offItems}
            onSelectDay={(day) => href({ tab: 'ngay', date: day })}
            onAssign={onAssign}
          />
          <div className="flex flex-col gap-3 lg:hidden">
            <DayPicker
              days={weekDays}
              counts={
                new Map(
                  weekList.map(
                    ({ day, people: list }) =>
                      [
                        day,
                        list.reduce(
                          (n, p) => n + p.entries.filter((e) => e.kind === 'appointment').length,
                          0,
                        ),
                      ] as const,
                  ),
                )
              }
              value={selectedDay}
              today={todayInVietnam()}
              onChange={(day) => setPick({ anchor: date, day })}
            />
            <section aria-label={dayLongLabel(selectedDay)}>
              <h2 aria-live="polite" className="mb-2 text-sm font-semibold text-ink">
                {dayLongLabel(selectedDay)}
              </h2>
              {selectedList.every((p) => p.entries.length === 0) ? (
                <p className="text-sm text-ink-muted">{t('empty.day')}</p>
              ) : (
                <ScheduleList people={selectedList} />
              )}
            </section>
          </div>
        </>
      );
    return (
      <div className="flex flex-col gap-4">
        {weekList.map(({ day, people: list }) => (
          <section key={day} aria-label={dayLongLabel(day)}>
            <h2 className="mb-2 text-sm font-semibold text-ink">{dayLongLabel(day)}</h2>
            <ScheduleList people={list} />
          </section>
        ))}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeading title={t('title')} />
      {branches.length === 0 ? (
        <EmptyState as="h2" title={t('noBranch')} description={t('noBranch')} />
      ) : (
        <>
          <div className="flex flex-col gap-3 border-b border-line sm:flex-row sm:items-end sm:justify-between">
            <Tabs
              label={t('tabs.label')}
              value={tab}
              onChange={(value) => update({ tab: value as ScheduleTab })}
              items={[
                { value: 'ngay', label: t('tabs.day'), panelId: PANEL_ID },
                { value: 'tuan', label: t('tabs.week'), panelId: PANEL_ID },
                { value: 'nguoi', label: t('tabs.person'), panelId: PANEL_ID },
              ]}
            />
            <div className="mb-2 flex min-w-0 flex-wrap items-center gap-2">
              {branches.length > 1 ? (
                <label className="flex items-center gap-2 text-sm font-medium">
                  <span>{t('branch')}</span>
                  <select
                    className={selectClass}
                    value={branchId}
                    onChange={(event) => update({ branch: event.target.value })}
                  >
                    {branches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {(shifts.data?.performers ?? []).length > 0 ? (
                <label className="flex items-center gap-2 text-sm font-medium">
                  <span>{t('roleFilter.label')}</span>
                  <select
                    className={selectClass}
                    value={role}
                    onChange={(event) => update({ vai: event.target.value as RosterRole })}
                  >
                    <option value="tat-ca">{t('roleFilter.all')}</option>
                    <option value="nguoi-lam">{t('roleFilter.performer')}</option>
                    <option value="nhan-vien-khac">{t('roleFilter.staff')}</option>
                  </select>
                </label>
              ) : null}
              {tab === 'nguoi' && (shifts.data?.performers ?? []).length > 0 ? (
                <label className="flex items-center gap-2 text-sm font-medium">
                  <span>{t('person')}</span>
                  <select
                    className={selectClass}
                    value={userId}
                    disabled={roster.length === 0}
                    onChange={(event) => update({ user: event.target.value })}
                  >
                    {roster.map((p) => (
                      <option key={p.userId} value={p.userId}>
                        {p.displayName}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <Button
                variant="ghost"
                aria-label={t('date.previous')}
                onClick={() => shiftDate(tab === 'ngay' ? -1 : -7)}
              >
                <ChevronLeft aria-hidden="true" />
              </Button>
              <span className="hidden items-center gap-2 text-sm font-medium sm:flex">
                <CalendarDays aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                {titleDate}
              </span>
              <input
                aria-label={t('date.label')}
                className="h-11 rounded-control border border-line bg-surface-raised px-2 text-base text-ink sm:text-sm"
                type="date"
                value={date}
                onChange={(event) => update({ date: event.target.value })}
              />
              <Button
                variant="ghost"
                aria-label={t('date.next')}
                onClick={() => shiftDate(tab === 'ngay' ? 1 : 7)}
              >
                <ChevronRight aria-hidden="true" />
              </Button>
            </div>
          </div>
          <section
            id={PANEL_ID}
            role="tabpanel"
            aria-label={t(`tabs.${tab === 'ngay' ? 'day' : tab === 'tuan' ? 'week' : 'person'}`)}
          >
            {shifts.data?.performersTruncated ? (
              <div className="mb-3">
                <Notice tone="warning">{t('truncated')}</Notice>
              </div>
            ) : null}
            {appointments.data?.truncated ? (
              <div className="mb-3">
                <Notice tone="warning">{t('appointmentsTruncated')}</Notice>
              </div>
            ) : null}
            {timeOff.isError ? (
              <div className="mb-3">
                <Notice tone="warning" live>
                  <p className="font-medium">{t('timeOffError')}</p>
                  <Button variant="outline" className="mt-2" onClick={() => void timeOff.refetch()}>
                    {t('retry')}
                  </Button>
                </Notice>
              </div>
            ) : null}
            {appointments.isError ? (
              <div className="mb-3">
                <Notice tone="warning" live>
                  <p className="font-medium">{t('appointmentsError')}</p>
                  <Button
                    variant="outline"
                    className="mt-2"
                    onClick={() => void appointments.refetch()}
                  >
                    {t('retry')}
                  </Button>
                </Notice>
              </div>
            ) : null}
            {canManage && roster.length > 0 ? (
              <div className="mb-3">
                <WeekActions
                  branchId={branchId}
                  monday={monday}
                  userId={tab === 'nguoi' ? userId : null}
                  allowCopy={tab !== 'ngay'}
                  onAssign={() => setBulkOpen(true)}
                  onForbidden={() => setRevoked(true)}
                />
              </div>
            ) : null}
            <ScheduleMoveProvider
              me={me}
              roster={performers}
              shifts={moveShifts}
              timeOff={offItems}
              appts={appts}
            >
              {body()}
            </ScheduleMoveProvider>
            {canManage && bulkOpen ? (
              <BulkAssignShiftDialog
                open={bulkOpen}
                onClose={() => setBulkOpen(false)}
                branchId={branchId}
                roster={roster.map((p) => ({ id: p.userId, name: p.displayName }))}
                weekDates={weekDays}
                defaultDates={bulkOpen ? bulkDefaults().dates : []}
                defaultUserIds={bulkOpen ? bulkDefaults().userIds : null}
                onForbidden={() => setRevoked(true)}
              />
            ) : null}
            {canManage ? (
              <AssignShiftDialog
                branchId={branchId}
                cell={assignCell}
                personName={assignCell ? nameOf(assignCell.userId) : ''}
                shifts={segments}
                onClose={() => setAssignCell(null)}
                onForbidden={() => setRevoked(true)}
              />
            ) : null}
          </section>
        </>
      )}
    </div>
  );
}
