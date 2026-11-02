'use client';
// Tenant list (US-ADM-03): name, domain, plan, branches and users used / quota, status. Only
// counters and subscription data: nothing here reads customers, messages or staff. A tenant over
// its quota (after a plan was lowered) is flagged. Filters go to the server; pages use a cursor.
import { useInfiniteQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@/components/ui/button';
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
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

type Summary = components['schemas']['PlatformTenantSummaryDto'];
type Status = Summary['status'];
const SELECT =
  'h-10 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

export const isOverQuota = (s: Summary): boolean =>
  s.subscription !== null &&
  (s.subscription.usedBranches > s.subscription.branchQuota ||
    s.subscription.usedUsers > s.subscription.userQuota);

export function TenantList() {
  const t = useTranslations('platform.tenants');
  const session = useAuthSession();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<Status | ''>('');
  const q = useDebounced(search.trim(), 300);

  const list = useInfiniteQuery({
    queryKey: ['platform', 'tenants', { q, status }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/platform/tenants', {
          params: {
            query: { cursor: pageParam, ...(q ? { q } : {}), ...(status ? { status } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = q !== '' || status !== '';

  const plan = (s: Summary) => s.subscription?.planCode ?? t('list.noPlan');
  const used = (used: number, quota: number) => `${used}/${quota}`;
  const branches = (s: Summary) =>
    s.subscription ? used(s.subscription.usedBranches, s.subscription.branchQuota) : '–';
  const users = (s: Summary) =>
    s.subscription ? used(s.subscription.usedUsers, s.subscription.userQuota) : '–';
  const over = (s: Summary) =>
    isOverQuota(s) ? (
      <span className="ml-1 text-xs font-semibold">[{t('list.overQuota')}]</span>
    ) : null;
  const name = (s: Summary) => (
    <Link
      href={`/quan-tri/tenant/${s.id}`}
      className="font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      {s.name}
    </Link>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <Link href="/quan-tri/tenant/moi" className={buttonVariants()}>
          {t('create')}
        </Link>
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
          aria-label={t('filters.status')}
          value={status}
          onChange={(e) => setStatus(e.target.value as Status | '')}
          className={SELECT}
        >
          <option value="">{t('filters.all')}</option>
          {(['active', 'suspended'] as const).map((s) => (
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
                <TableHead>{t('columns.domain')}</TableHead>
                <TableHead>{t('columns.plan')}</TableHead>
                <TableHead>{t('columns.branches')}</TableHead>
                <TableHead>{t('columns.users')}</TableHead>
                <TableHead>{t('columns.status')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((s) => (
                <TableRow key={s.id}>
                  <TableCell>{name(s)}</TableCell>
                  <TableCell>{s.defaultHostname ?? t('list.noDomain')}</TableCell>
                  <TableCell>{plan(s)}</TableCell>
                  <TableCell>
                    {branches(s)}
                    {over(s)}
                  </TableCell>
                  <TableCell>{users(s)}</TableCell>
                  <TableCell>{t(`status.${s.status}`)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <ul aria-label={t('list.aria')} className="flex flex-col gap-2 md:hidden">
            {items.map((s) => (
              <li
                key={s.id}
                className="flex flex-col gap-1 rounded-lg border border-line bg-surface-raised p-3 text-sm"
              >
                {name(s)}
                <span className="text-ink-muted">{s.defaultHostname ?? t('list.noDomain')}</span>
                <span>
                  {plan(s)} · {t('columns.branches')} {branches(s)} · {t('columns.users')}{' '}
                  {users(s)}
                  {over(s)}
                </span>
                <span className="text-ink-muted">{t(`status.${s.status}`)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {list.hasNextPage ? (
        <Button
          variant="outline"
          className="self-start"
          aria-disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {t('list.loadMore')}
        </Button>
      ) : null}
    </div>
  );
}
