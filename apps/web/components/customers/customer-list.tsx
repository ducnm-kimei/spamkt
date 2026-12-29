'use client';
// S3-18a; US-CUS-01, US-CUS-04; brainstorm §3.2; invariants 2, 7: the customer list. Search and
// filters go to the server (cursor pages of 30); the API scopes the rows and masks every phone, so
// the phone is printed verbatim and there is no reveal here. The "Phụ trách" filter is drawn only
// with user.manage (display only: the API checks each parameter again).
import {
  CUSTOMER_SOURCES,
  CUSTOMER_STAGES,
  CUSTOMER_TIERS,
  normalizePhone,
  type CustomerListItem,
} from '@spamkt/shared';
import { Download, Plus, Upload, UserRound, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { canSeeDebtors, DebtorList } from '@/components/billing/debtor-list';
import { AddCustomerDialog } from '@/components/customers/add-customer-dialog';
import { DuplicatesNotice } from '@/components/customers/duplicates-notice';
import { ImportDialog } from '@/components/customers/import-dialog';
import { ExportDialog } from '@/components/customers/export-dialog';
import { ZaloFindDialog } from '@/components/customers/zalo-find-dialog';
import { toneOf } from '@/components/inbox/customer-tags-editor';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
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
import { can, type Me } from '@/lib/auth/use-me';
import { useAssigneeOptions, useCustomerTagDefs } from '@/lib/inbox/queries';
import { conversationAvatarOf } from '@/lib/inbox/model';
import { canLookupNewPhone } from '@/lib/customers/zalo-outreach';
import { useCustomerList, type CustomerListFilters } from '@/lib/customers/queries';

const SEARCH_DEBOUNCE_MS = 300;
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

export function CustomerList({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('customers');
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  // The phone lives in state only: never in a URL, storage or a query key.
  const [findPhone, setFindPhone] = useState<string | null>(null);
  const [filters, setFilters] = useState<CustomerListFilters>({});
  const [view, setView] = useState<'all' | 'debtors'>('all');
  const showDebtors = view === 'debtors' && canSeeDebtors(me);
  const q = useDebounced(search.trim(), SEARCH_DEBOUNCE_MS);
  const query = { ...filters, q };
  const tags = useCustomerTagDefs(true);
  const staff = useAssigneeOptions(can(me, 'user.manage'));
  const list = useCustomerList(query);
  const { refetch: reload } = list;
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = q !== '' || Object.values(filters).some(Boolean);
  const offerZalo =
    canLookupNewPhone(me) &&
    normalizePhone(q) !== undefined &&
    q === search.trim() &&
    list.data !== undefined &&
    items.length === 0 &&
    !list.isFetching;
  const pick =
    <K extends keyof CustomerListFilters>(key: K) =>
    (value: string) =>
      setFilters((current) => ({ ...current, [key]: value as CustomerListFilters[K] }));

  return (
    <div className="flex flex-col gap-6">
      <PageHeading
        eyebrow={t('list.eyebrow')}
        title={t('list.title')}
        description={t('list.description')}
        actions={
          <div className="flex flex-wrap gap-2">
            {can(me, 'customer.edit') ? (
              <Button onClick={() => setAdding(true)}>
                <Plus aria-hidden="true" />
                {t('add.open')}
              </Button>
            ) : null}
            {can(me, 'customer.import') ? (
              <Button variant="outline" onClick={() => setImporting(true)}>
                <Upload aria-hidden="true" />
                {t('import.open')}
              </Button>
            ) : null}
            {can(me, 'customer.export') && can(me, 'customer.view') ? (
              <Button variant="outline" onClick={() => setExporting(true)}>
                <Download aria-hidden="true" />
                {t('export.open')}
              </Button>
            ) : null}
          </div>
        }
      />
      <DuplicatesNotice me={me} />
      {findPhone !== null ? (
        <ZaloFindDialog phone={findPhone} onClose={() => setFindPhone(null)} />
      ) : null}
      {can(me, 'customer.edit') ? (
        <AddCustomerDialog open={adding} onOpenChange={setAdding} />
      ) : null}
      {can(me, 'customer.import') ? (
        <ImportDialog open={importing} onOpenChange={setImporting} />
      ) : null}
      {can(me, 'customer.export') && can(me, 'customer.view') ? (
        <ExportDialog
          open={exporting}
          onOpenChange={setExporting}
          filters={filters}
          searching={q !== ''}
          me={me}
        />
      ) : null}
      {canSeeDebtors(me) ? (
        <div role="group" aria-label={t('debtors.viewGroup')} className="flex flex-wrap gap-2">
          {(['all', 'debtors'] as const).map((value) => (
            <Button
              key={value}
              variant={view === value ? 'default' : 'outline'}
              aria-pressed={view === value}
              onClick={() => setView(value)}
            >
              {t(`debtors.views.${value}`)}
            </Button>
          ))}
        </div>
      ) : null}
      {showDebtors ? (
        <DebtorList me={me} />
      ) : (
        <>
          <Card>
            <CardContent className="flex flex-col gap-4">
              <form
                role="search"
                aria-label={t('list.filters')}
                className="flex flex-wrap gap-2"
                onSubmit={(event) => event.preventDefault()}
              >
                <div className="w-full sm:w-80">
                  <SearchBox
                    label={t('list.searchLabel')}
                    placeholder={t('list.search')}
                    aria-describedby="customer-search-hint"
                    value={search}
                    maxLength={100}
                    onChange={setSearch}
                  />
                  <p id="customer-search-hint" className="mt-1 text-xs text-ink-muted">
                    {t('list.searchHint')}
                  </p>
                </div>
                <FilterSelect
                  label={t('list.tag')}
                  all={t('list.allTags')}
                  value={filters.tagId ?? ''}
                  onChange={pick('tagId')}
                  options={(tags.data ?? []).map((tag) => [tag.id, tag.name])}
                />
                <FilterSelect
                  label={t('list.sourceFilter')}
                  all={t('list.allSources')}
                  value={filters.source ?? ''}
                  onChange={pick('source')}
                  options={CUSTOMER_SOURCES.map((source) => [source, t(`source.${source}`)])}
                />
                <FilterSelect
                  label={t('list.tierFilter')}
                  all={t('list.allTiers')}
                  value={filters.tier ?? ''}
                  onChange={pick('tier')}
                  options={CUSTOMER_TIERS.map((tier) => [tier, t(`tier.${tier}`)])}
                />
                <FilterSelect
                  label={t('list.stageFilter')}
                  all={t('list.allStages')}
                  value={filters.stage ?? ''}
                  onChange={pick('stage')}
                  options={CUSTOMER_STAGES.map((stage) => [stage, t(`stage.${stage}`)])}
                />
                {can(me, 'user.manage') ? (
                  <FilterSelect
                    label={t('list.assignee')}
                    all={t('list.allAssignees')}
                    value={filters.assigneeUserId ?? ''}
                    onChange={pick('assigneeUserId')}
                    options={(staff.data ?? []).map((user) => [user.id, user.fullName])}
                  />
                ) : null}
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
                  <Button variant="outline" className="mt-2" onClick={() => void reload()}>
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
              {offerZalo ? (
                <div className="flex justify-center">
                  <Button variant="outline" onClick={() => setFindPhone(q)}>
                    {t('zaloOutreach.lookup')}
                  </Button>
                </div>
              ) : null}
              {items.length > 0 ? (
                <Table aria-label={t('list.aria')} stackOnPhone>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('list.columns.customer')}</TableHead>
                      <TableHead>{t('list.columns.contact')}</TableHead>
                      <TableHead>{t('list.columns.tags')}</TableHead>
                      <TableHead>{t('list.columns.branchSource')}</TableHead>
                      <TableHead>{t('list.columns.assignee')}</TableHead>
                      <TableHead>
                        <span className="sr-only">{t('list.view')}</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {items.map((customer) => (
                      <CustomerRow key={customer.id} customer={customer} />
                    ))}
                  </TableBody>
                </Table>
              ) : null}
            </CardContent>
          </Card>
          {list.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                aria-disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {t('list.loadMore')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function FilterSelect({
  label,
  all,
  value,
  onChange,
  options,
}: Readonly<{
  label: string;
  all: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly (readonly [string, string])[];
}>) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">{all}</option>
      {options.map(([id, text]) => (
        <option key={id} value={id}>
          {text}
        </option>
      ))}
    </select>
  );
}

function CustomerRow({ customer }: Readonly<{ customer: CustomerListItem }>) {
  const t = useTranslations('customers');
  const name = customer.name?.trim() || t('unnamed');
  const avatar = conversationAvatarOf({ name: customer.avatarName, threadType: 'user' });
  return (
    <TableRow>
      <TableCell label={t('list.columns.customer')}>
        <div className="flex min-w-0 items-center gap-3">
          <Avatar
            decorative
            size="sm"
            src={customer.avatarUrl}
            name={avatar.kind === 'initials' ? avatar.name : name}
            icon={avatar.kind === 'initials' ? undefined : UserRound}
          />
          <span className="font-medium break-words text-ink">{name}</span>
        </div>
      </TableCell>
      <TableCell label={t('list.columns.contact')}>{customer.phone ?? t('list.noPhone')}</TableCell>
      <TableCell label={t('list.columns.tags')}>
        <span className="flex flex-wrap gap-1">
          {customer.tags.map((tag) => (
            <Badge key={tag.id} tone={toneOf(tag.color)}>
              {tag.name}
            </Badge>
          ))}
        </span>
      </TableCell>
      <TableCell label={t('list.columns.branchSource')}>
        <span className="flex flex-col">
          <span>{t(`source.${customer.source}`)}</span>
        </span>
      </TableCell>
      <TableCell label={t('list.columns.assignee')}>
        {customer.saleAssignees.length > 0
          ? customer.saleAssignees.map((sale) => sale.name).join(', ')
          : t('list.noAssignee')}
      </TableCell>
      <TableCell>
        <Link
          href={`/khach-hang/${customer.id}`}
          className="inline-flex min-h-11 items-center font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          {t('list.view')}
        </Link>
      </TableCell>
    </TableRow>
  );
}
