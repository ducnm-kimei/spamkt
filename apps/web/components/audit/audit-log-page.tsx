'use client';
// "Nhật ký thao tác" (S1-23; US-AUD-04): the tenant's audit trail for the owner / audit.view. The
// server decides who may read it (403 -> the 403 page); the menu entry is hidden by can('audit.view')
// for display only. Cursor pages ("Tải thêm"); time window presets of 7, 30 or 90 days (the API's
// maximum); filters by action and by staff member. Times are shown in Asia/Ho_Chi_Minh by the
// IntlProvider. Only what the API returns is shown: no phone, token or health data exists in it.
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { ScrollText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { AuditValues } from './audit-values';

const RANGES = [7, 30, 90] as const;
const DAY_MS = 86_400_000;
/** Actions with a label in messages (audit.actions); the server accepts any, this list only drives the filter. */
export const FILTER_ACTIONS = [
  'auth.login_succeeded',
  'auth.login_failed',
  'auth.logout',
  'auth.session_revoked',
  'role.created',
  'role.updated',
  'role.deleted',
  'user_role.assigned',
  'user_role.revoked',
  'user.created',
  'user.updated',
  'user.disabled',
  'user.enabled',
  'user.identifier_changed',
  'user.activation_link_created',
  'user.password_reset_link_created',
  'user.password_changed',
  'branch.created',
  'branch.updated',
  'branch.archived',
  'tenant.settings_changed',
] as const;

const selectClass =
  'h-10 rounded-md border border-line bg-surface-raised px-3 text-base text-ink pointer-fine:text-sm';

export function AuditLogPage() {
  const t = useTranslations('audit');
  const format = useFormatter();
  const session = useAuthSession();
  const [range, setRange] = useState<(typeof RANGES)[number]>(7);
  const [action, setAction] = useState('');
  const [actorId, setActorId] = useState('');
  // The window end is fixed per filter choice, so "Tải thêm" pages one consistent window.
  const [anchor, setAnchor] = useState(() => Date.now());
  const refresh = () => setAnchor(Date.now());
  const timeWindow = useMemo(
    () => ({
      from: new Date(anchor - range * DAY_MS).toISOString(),
      to: new Date(anchor).toISOString(),
    }),
    [anchor, range],
  );

  const staff = useQuery({
    queryKey: ['audit-logs', 'staff'],
    queryFn: () => unwrap(session.api().GET('/users', { params: { query: { limit: 100 } } })),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const list = useInfiniteQuery({
    queryKey: ['audit-logs', timeWindow, action, actorId],
    // A changed filter keeps the old table on screen until the new one arrives.
    placeholderData: keepPreviousData,
    initialPageParam: undefined as string | undefined,
    retry: false,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/audit-logs', {
          params: {
            query: {
              ...timeWindow,
              ...(action ? { action } : {}),
              ...(actorId ? { actorId } : {}),
              limit: 50,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });

  if (list.error instanceof ApiError && list.error.status === 403) return <ForbiddenPage />;

  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const labelOf = (code: string) =>
    (FILTER_ACTIONS as readonly string[]).includes(code)
      ? t(`actions.${code.replace('.', '_')}` as never)
      : code;
  const actorOf = (actor: { kind: string; name: string | null }) =>
    actor.name ?? t(`actorKinds.${actor.kind}` as never);
  const when = (iso: string) =>
    format.dateTime(new Date(iso), { dateStyle: 'short', timeStyle: 'medium' });

  return (
    <main className="flex flex-col gap-6">
      <PageHeading eyebrow={t('eyebrow')} title={t('title')} description={t('intro')} />
      <Notice>{t('appendOnly')}</Notice>
      <Card>
        <CardContent className="flex flex-col gap-4 pt-5">
          <form
            className="flex flex-wrap items-end gap-3"
            aria-label={t('filters.label')}
            onSubmit={(e) => e.preventDefault()}
          >
            <label className="flex flex-col gap-1 text-sm">
              {t('filters.range')}
              <select
                className={selectClass}
                value={range}
                onChange={(e) => {
                  setRange(Number(e.target.value) as (typeof RANGES)[number]);
                  refresh();
                }}
              >
                {RANGES.map((d) => (
                  <option key={d} value={d}>
                    {t('filters.days', { count: d })}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm">
              {t('filters.action')}
              <select
                className={selectClass}
                value={action}
                onChange={(e) => setAction(e.target.value)}
              >
                <option value="">{t('filters.any')}</option>
                {FILTER_ACTIONS.map((a) => (
                  <option key={a} value={a}>
                    {labelOf(a)}
                  </option>
                ))}
              </select>
            </label>
            {staff.data ? (
              <label className="flex flex-col gap-1 text-sm">
                {t('filters.actor')}
                <select
                  className={selectClass}
                  value={actorId}
                  onChange={(e) => setActorId(e.target.value)}
                >
                  <option value="">{t('filters.any')}</option>
                  {staff.data.items.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.fullName}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <Button variant="outline" size="sm" type="button" onClick={refresh}>
              {t('filters.refresh')}
            </Button>
          </form>

          {list.isPending ? (
            <p role="status" className="text-sm text-ink-muted">
              {t('loading')}
            </p>
          ) : null}
          {list.isError ? (
            <div className="flex flex-col items-start gap-2">
              <Notice tone="danger" live>
                {t('loadError')}
              </Notice>
              <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                {t('retry')}
              </Button>
            </div>
          ) : null}
          {list.data && items.length === 0 ? (
            <EmptyState
              as="h2"
              icon={ScrollText}
              title={t('emptyTitle')}
              description={t('empty')}
            />
          ) : null}
          {items.length > 0 ? (
            <Table aria-label={t('title')} stackOnPhone>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('columns.time')}</TableHead>
                  <TableHead>{t('columns.actor')}</TableHead>
                  <TableHead>{t('columns.action')}</TableHead>
                  <TableHead>{t('columns.details')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell label={t('columns.time')} className="whitespace-nowrap align-top">
                      {when(row.createdAt)}
                    </TableCell>
                    <TableCell label={t('columns.actor')} className="align-top">
                      {actorOf(row.actor)}
                    </TableCell>
                    <TableCell label={t('columns.action')} className="align-top">
                      <span className="font-medium">{labelOf(row.action)}</span>
                      {row.objectId ? (
                        <span className="block font-mono text-xs text-ink-muted">
                          {row.objectType} {row.objectId.slice(0, 8)}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell label={t('columns.details')} className="align-top">
                      <div className="flex flex-col gap-2">
                        <AuditValues label={t('columns.before')} values={row.before} />
                        <AuditValues label={t('columns.after')} values={row.after} />
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
          {list.hasNextPage ? (
            <Button
              variant="outline"
              size="sm"
              aria-disabled={list.isFetchingNextPage}
              onClick={() => {
                if (!list.isFetchingNextPage) void list.fetchNextPage();
              }}
              className="self-start"
            >
              {t('loadMore')}
            </Button>
          ) : null}
        </CardContent>
      </Card>
    </main>
  );
}
