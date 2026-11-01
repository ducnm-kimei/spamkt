'use client';
// Staff list (US-TEN-07): search and filters are sent to the server (cursor pages of 50); a manager
// only receives staff inside their scope, and a role at a branch outside it comes back hidden
// ("Cơ sở khác"). `can()` only decides what to draw: the API answers 403/404 on its own.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { components } from '@/lib/api/schema';
import { can, useMe } from '@/lib/auth/use-me';
import { useAssignableRoles } from '@/lib/staff/use-roles';
import { CreateStaffDialog } from './create-dialog';

type Staff = components['schemas']['StaffDto'];
type Status = Staff['status'];
const STATUSES: readonly Status[] = ['active', 'invited', 'disabled'];
const SELECT_CLASS =
  'h-10 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

export function StaffPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'user.manage')) return <ForbiddenPage />;
  return <StaffList />;
}

function StaffList() {
  const t = useTranslations('staff');
  const format = useFormatter();
  const session = useAuthSession();
  const me = useMe().data!;
  const roles = useAssignableRoles(me);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<Status | ''>('active');
  const [branchId, setBranchId] = useState('');
  const [roleId, setRoleId] = useState('');
  const [creating, setCreating] = useState(false);
  const q = useDebounced(search.trim(), 300);

  const list = useInfiniteQuery({
    queryKey: ['staff', 'list', { q, status, branchId, roleId }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/users', {
          params: {
            query: {
              cursor: pageParam,
              ...(q ? { q } : {}),
              ...(status ? { status } : {}),
              ...(branchId ? { branchId } : {}),
              ...(roleId ? { roleId } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const quota = useQuery({
    queryKey: ['subscription'],
    queryFn: () => unwrap(session.api().GET('/tenant/subscription')),
    enabled: can(me, 'subscription.manage'),
  });

  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const total = list.data?.pages[0]?.total;
  const filtered = q !== '' || status !== 'active' || branchId !== '' || roleId !== '';
  const loginText = (s: Staff) =>
    s.lastLoginAt
      ? format.dateTime(new Date(s.lastLoginAt), { dateStyle: 'short' })
      : t('list.never');

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-4 px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">
          {t('title')}
          {total !== undefined ? (
            <span className="ml-2 text-base font-normal text-ink-muted">
              {t('count', { count: total })}
            </span>
          ) : null}
        </h1>
        <Button onClick={() => setCreating(true)}>{t('add')}</Button>
      </div>

      <form
        role="search"
        aria-label={t('filters.label')}
        className="flex flex-wrap gap-2"
        onSubmit={(e) => e.preventDefault()}
      >
        <Input
          type="search"
          aria-label={t('filters.search')}
          placeholder={t('filters.search')}
          value={search}
          maxLength={100}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full sm:w-64"
        />
        <select
          aria-label={t('filters.branch')}
          value={branchId}
          onChange={(e) => setBranchId(e.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">{`${t('filters.branch')}: ${t('filters.all')}`}</option>
          {me.branches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <select
          aria-label={t('filters.role')}
          value={roleId}
          onChange={(e) => setRoleId(e.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">{`${t('filters.role')}: ${t('filters.all')}`}</option>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <select
          aria-label={t('filters.status')}
          value={status}
          onChange={(e) => setStatus(e.target.value as Status | '')}
          className={SELECT_CLASS}
        >
          <option value="">{t('filters.statusAll')}</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(`status.${s}`)}
            </option>
          ))}
        </select>
      </form>

      {list.isPending ? (
        <p role="status" className="text-ink-muted">
          {t('list.loading')}
        </p>
      ) : null}
      {list.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="font-medium">
            {t('list.loadError')}
          </p>
          <Button variant="outline" onClick={() => void list.refetch()}>
            {t('list.retry')}
          </Button>
        </div>
      ) : null}
      {list.data && items.length === 0 ? (
        <p className="text-ink-muted">{filtered ? t('list.noMatch') : t('list.empty')}</p>
      ) : null}

      {items.length > 0 ? (
        <>
          <Table aria-label={t('list.aria')} containerClassName="hidden md:block">
            <TableHeader>
              <TableRow>
                <TableHead>{t('columns.name')}</TableHead>
                <TableHead>{t('columns.roles')}</TableHead>
                <TableHead>{t('columns.status')}</TableHead>
                <TableHead>{t('columns.lastLogin')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((s) => (
                <TableRow key={s.id}>
                  <TableCell>
                    <NameLink staff={s} />
                  </TableCell>
                  <TableCell>
                    <Memberships staff={s} />
                  </TableCell>
                  <TableCell>{t(`status.${s.status}`)}</TableCell>
                  <TableCell>{loginText(s)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <ul aria-label={t('list.aria')} className="flex flex-col gap-2 md:hidden">
            {items.map((s) => (
              <li
                key={s.id}
                className="flex flex-col gap-1 rounded-lg border border-line bg-surface-raised p-3"
              >
                <NameLink staff={s} />
                <Memberships staff={s} />
                <span className="text-sm text-ink-muted">
                  {t(`status.${s.status}`)} · {loginText(s)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        {quota.data ? (
          <p className="text-sm text-ink-muted">
            {t('usage', { used: quota.data.usedUsers, quota: quota.data.userQuota })}
          </p>
        ) : (
          <span />
        )}
        {list.hasNextPage ? (
          <Button
            variant="outline"
            aria-disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {t('list.loadMore')}
          </Button>
        ) : null}
      </div>

      <CreateStaffDialog me={me} roles={roles} open={creating} onOpenChange={setCreating} />
    </main>
  );
}

function NameLink({ staff }: Readonly<{ staff: Staff }>) {
  const t = useTranslations('staff');
  return (
    <div className="flex flex-col">
      <Link
        href={`/nhan-vien/${staff.id}`}
        className="font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      >
        {staff.fullName}
      </Link>
      {/* Phone and email arrive already masked for callers without the full-number permission. */}
      <span className="text-sm text-ink-muted">
        {staff.phone ?? staff.email ?? t('list.noContact')}
      </span>
    </div>
  );
}

function Memberships({ staff }: Readonly<{ staff: Staff }>) {
  const t = useTranslations('staff.membership');
  const labels = staff.memberships.map((m) => `${m.branch?.name ?? t('chain')} · ${m.role.name}`);
  if (staff.hasHiddenMemberships) labels.push(t('hidden'));
  return <span className="text-sm">{labels.join('   ')}</span>;
}
