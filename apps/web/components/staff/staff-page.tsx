'use client';
// Staff list (US-TEN-07): search and filters are sent to the server (cursor pages of 50); a manager
// only receives staff inside their scope, and a role at a branch outside it comes back hidden
// ("Cơ sở khác"). `can()` only decides what to draw: the API answers 403/404 on its own.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Plus, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { SearchBox } from '@/components/ui/search-box';
import { Skeleton } from '@/components/ui/skeleton';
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
import { StaffFrame } from './staff-frame';

type Staff = components['schemas']['StaffDto'];
type Status = Staff['status'];
const STATUSES: readonly Status[] = ['active', 'invited', 'disabled'];
const STAFF_STATUS_TONE = {
  active: 'success',
  invited: 'warning',
  disabled: 'neutral',
} as const satisfies Record<Status, 'success' | 'warning' | 'neutral'>;
const SELECT_CLASS =
  'h-11 rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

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
    <StaffFrame
      me={me}
      current="/nhan-vien"
      actions={
        <>
          {total !== undefined ? <Badge tone="brand">{t('count', { count: total })}</Badge> : null}
          <Button onClick={() => setCreating(true)}>
            <Plus aria-hidden="true" /> {t('add')}
          </Button>
        </>
      }
    >
      <Card>
        <CardContent className="flex flex-col gap-4">
          <form
            role="search"
            aria-label={t('filters.label')}
            className="flex flex-wrap gap-2"
            onSubmit={(e) => e.preventDefault()}
          >
            <div className="w-full sm:w-64">
              <SearchBox
                label={t('filters.search')}
                placeholder={t('filters.search')}
                value={search}
                maxLength={100}
                onChange={setSearch}
              />
            </div>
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
            <div role="status" className="flex flex-col gap-3">
              <span className="sr-only">{t('list.loading')}</span>
              {[0, 1, 2].map((key) => (
                <Skeleton key={key} className="h-12" />
              ))}
            </div>
          ) : null}
          {list.isError ? (
            <Notice tone="danger" live>
              <p className="font-medium">{t('list.loadError')}</p>
              <Button variant="outline" className="mt-2" onClick={() => void list.refetch()}>
                {t('list.retry')}
              </Button>
            </Notice>
          ) : null}
          {list.data && items.length === 0 ? (
            <EmptyState
              as="h2"
              icon={UsersRound}
              title={filtered ? t('list.noMatchTitle') : t('list.emptyTitle')}
              description={filtered ? t('list.noMatch') : t('list.empty')}
            />
          ) : null}

          {items.length > 0 ? (
            <Table aria-label={t('list.aria')} stackOnPhone>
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
                    <TableCell label={t('columns.name')}>
                      <div className="flex items-center gap-3">
                        <Avatar decorative size="sm" name={s.fullName} />
                        <NameLink staff={s} />
                      </div>
                    </TableCell>
                    <TableCell label={t('columns.roles')}>
                      <Memberships staff={s} />
                    </TableCell>
                    <TableCell label={t('columns.status')}>
                      <Badge tone={STAFF_STATUS_TONE[s.status]}>{t(`status.${s.status}`)}</Badge>
                    </TableCell>
                    <TableCell label={t('columns.lastLogin')}>{loginText(s)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
        </CardContent>
      </Card>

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
    </StaffFrame>
  );
}

function NameLink({ staff }: Readonly<{ staff: Staff }>) {
  const t = useTranslations('staff');
  return (
    <div className="flex min-w-0 flex-col">
      <Link
        href={`/nhan-vien/${staff.id}`}
        className="font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      >
        {staff.fullName}
      </Link>
      {/* Phone and email arrive already masked for callers without the full-number permission. */}
      <span className="text-sm break-words text-ink-muted">
        {staff.phone ?? staff.email ?? t('list.noContact')}
      </span>
    </div>
  );
}

function Memberships({ staff }: Readonly<{ staff: Staff }>) {
  const t = useTranslations('staff.membership');
  const labels = staff.memberships.map((m) => `${m.branch?.name ?? t('chain')} · ${m.role.name}`);
  if (staff.hasHiddenMemberships) labels.push(t('hidden'));
  return (
    <span className="flex flex-col text-sm">
      {labels.map((label, index) => (
        <span key={index}>{label}</span>
      ))}
    </span>
  );
}
