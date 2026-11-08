'use client';
// Tenant list (US-ADM-03): name, domain, plan, branches and users used / quota, status. Only
// counters and subscription data: nothing here reads customers, messages or staff. A tenant over
// its quota (after a plan was lowered) is flagged. Filters go to the server; pages use a cursor.
// Laid out after the demo `Admin` (S3-00e2): figures, then one table that stacks on a phone. No
// plan change or suspend in the table (C-10): both stay on the tenant page, behind a confirmation.
import { infiniteQueryOptions, useInfiniteQuery } from '@tanstack/react-query';
import { Building2, Plus } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { channelHealthQuery } from '@/components/platform/channel-health-overview';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { SearchBox } from '@/components/ui/search-box';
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
import { tenantFigures, zaloFigures } from '@/lib/platform/stats';

type Summary = components['schemas']['PlatformTenantSummaryDto'];
type Status = Summary['status'];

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

/** The tenant list (also read, unfiltered, by the platform figures: same key, one request). */
export function tenantsQuery(
  session: ReturnType<typeof useAuthSession>,
  { q, status }: { q: string; status: Status | '' },
) {
  return infiniteQueryOptions({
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
}

/**
 * Three figures from data the platform API already returns. The tenant list has no total: while
 * more pages exist the figures say "Ít nhất …" and how many tenants they counted. A failed read
 * shows "—" quietly (the table card reports a list error; the health page reports its own).
 */
function PlatformFigures() {
  const t = useTranslations('platform.tenants');
  const format = useFormatter();
  const session = useAuthSession();
  const all = useInfiniteQuery(tenantsQuery(session, { q: '', status: '' }));
  const health = useInfiniteQuery(channelHealthQuery(session, { q: '', filter: 'unhealthy' }));
  const tenant = all.data
    ? tenantFigures(
        all.data.pages.flatMap((p) => p.items),
        !all.hasNextPage,
      )
    : null;
  const zalo = zaloFigures(health.data?.pages[0]?.overview);
  const count = (n: number) =>
    tenant?.complete ? format.number(n) : t('stats.atLeast', { n: format.number(n) });
  const partial = tenant ? t('stats.partial', { n: format.number(tenant.total) }) : null;

  const card = (label: string, value: string, hint: ReactNode) => (
    <li>
      <Card className="h-full">
        <CardContent className="flex flex-col gap-2">
          <span className="text-sm text-ink-muted">{label}</span>
          <span className="font-display text-3xl font-semibold tabular-nums">{value}</span>
          {hint ? <span className="text-sm text-ink-muted">{hint}</span> : null}
        </CardContent>
      </Card>
    </li>
  );

  return (
    <ul aria-label={t('stats.label')} className="grid gap-4 min-[761px]:grid-cols-3">
      {card(
        t('stats.active'),
        tenant ? count(tenant.active) : '—',
        tenant
          ? tenant.complete
            ? t('stats.activeHint', { suspended: tenant.suspended, total: tenant.total })
            : partial
          : null,
      )}
      {card(
        t('stats.branches'),
        tenant ? count(tenant.branches) : '—',
        tenant ? (tenant.complete ? t('stats.branchesHint') : partial) : null,
      )}
      {card(
        t('stats.zalo'),
        zalo ? t('stats.zaloValue', { stable: zalo.stable, total: zalo.total }) : '—',
        <Link
          href="/quan-tri/kenh-zalo"
          className="inline-flex min-h-11 items-center font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          {t('stats.zaloLink')}
        </Link>,
      )}
    </ul>
  );
}

export function TenantList() {
  const t = useTranslations('platform.tenants');
  const p = useTranslations('platform');
  const format = useFormatter();
  const session = useAuthSession();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<Status | ''>('');
  const q = useDebounced(search.trim(), 300);

  const list = useInfiniteQuery(tenantsQuery(session, { q, status }));
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = q !== '' || status !== '';

  const plan = (s: Summary) => s.subscription?.planCode ?? t('list.noPlan');
  const used = (used: number, quota: number) => `${used}/${quota}`;
  const branches = (s: Summary) =>
    s.subscription ? used(s.subscription.usedBranches, s.subscription.branchQuota) : '–';
  const users = (s: Summary) =>
    s.subscription ? used(s.subscription.usedUsers, s.subscription.userQuota) : '–';
  const columns = {
    name: t('columns.name'),
    domain: t('columns.domain'),
    plan: t('columns.plan'),
    branches: t('columns.branches'),
    users: t('columns.users'),
    status: t('columns.status'),
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeading
        eyebrow={p('eyebrow')}
        title={t('heading')}
        description={t('description')}
        actions={
          <Link href="/quan-tri/tenant/moi" className={buttonVariants()}>
            <Plus aria-hidden="true" />
            {t('create')}
          </Link>
        }
      />
      <PlatformFigures />
      <Card>
        <CardHeader>
          <CardTitle as="h2">{t('list.title')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <form
            role="search"
            aria-label={t('filters.label')}
            className="flex flex-wrap gap-2"
            onSubmit={(e) => e.preventDefault()}
          >
            <SearchBox
              label={t('filters.search')}
              placeholder={t('filters.search')}
              value={search}
              maxLength={100}
              onChange={setSearch}
              className="min-[761px]:w-72"
            />
            <select
              aria-label={t('filters.status')}
              value={status}
              onChange={(e) => setStatus(e.target.value as Status | '')}
              className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm"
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
              <Notice tone="danger" live>
                {t('list.loadError')}
              </Notice>
              <Button variant="secondary" onClick={() => void list.refetch()}>
                {t('list.retry')}
              </Button>
            </div>
          ) : null}
          {list.data && items.length === 0 ? (
            <EmptyState
              as="h3"
              icon={Building2}
              title={p('emptyTitle')}
              description={filtered ? t('list.noMatch') : t('list.empty')}
            />
          ) : null}
          {items.length > 0 ? (
            <Table aria-label={t('list.aria')} stackOnPhone>
              <TableHeader>
                <TableRow>
                  <TableHead>{columns.name}</TableHead>
                  <TableHead>{columns.domain}</TableHead>
                  <TableHead>{columns.plan}</TableHead>
                  <TableHead>{columns.branches}</TableHead>
                  <TableHead>{columns.users}</TableHead>
                  <TableHead>{columns.status}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell label={columns.name}>
                      <div className="flex flex-col">
                        <Link
                          href={`/quan-tri/tenant/${s.id}`}
                          className="font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                        >
                          {s.name}
                        </Link>
                        <span className="block text-sm text-ink-muted">
                          {t('list.meta', {
                            slug: s.slug,
                            date: format.dateTime(new Date(s.createdAt), { dateStyle: 'short' }),
                          })}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell label={columns.domain}>
                      {s.defaultHostname ?? t('list.noDomain')}
                    </TableCell>
                    <TableCell label={columns.plan}>{plan(s)}</TableCell>
                    <TableCell label={columns.branches}>
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <span className="tabular-nums">{branches(s)}</span>
                        {isOverQuota(s) ? (
                          <Badge tone="warning">{t('list.overQuota')}</Badge>
                        ) : null}
                      </span>
                    </TableCell>
                    <TableCell label={columns.users} className="tabular-nums">
                      {users(s)}
                    </TableCell>
                    <TableCell label={columns.status}>
                      <Badge tone={s.status === 'active' ? 'success' : 'neutral'}>
                        {t(`status.${s.status}`)}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
          {list.hasNextPage ? (
            <Button
              variant="secondary"
              className="self-start"
              aria-disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {t('list.loadMore')}
            </Button>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
