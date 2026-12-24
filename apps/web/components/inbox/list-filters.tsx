'use client';
// S3-17c; US-INB-14/15; brainstorm §3.1, §3.7; CLAUDE.md invariants 2, 7: the filter row under the
// inbox tabs. Every choice only writes the query string; the API does the filtering and scoping.
// Controls are hidden from `/api/me` alone (display only: the API checks each parameter again).
import { INBOX_CONVERSATION_STATUSES } from '@spamkt/shared';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { can, type Me } from '@/lib/auth/use-me';
import {
  inboxQueryString,
  parseInboxFilters,
  type InboxFilters,
  type InboxTab,
} from '@/lib/inbox/model';
import { channelFilterOptions } from '@/lib/inbox/channel-label';
import { useAssigneeOptions, useCustomerTagDefs } from '@/lib/inbox/queries';
import { cn } from '@/lib/utils';

const selectClass = cn(
  'h-11 w-auto max-w-56 shrink-0 rounded-control border border-line bg-surface-raised px-2',
  'text-base text-ink pointer-fine:text-sm',
  'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand',
);

type FilterParam = 'status' | 'account' | 'unread' | 'sla' | 'assignee' | 'tag' | 'q';

export function ListFilters({
  me,
  filters,
  tabs,
  accounts,
  names,
}: Readonly<{
  me: Me;
  filters: InboxFilters;
  tabs: readonly InboxTab[];
  accounts: readonly { channelAccountId: string; branchName: string }[];
  /** channelAccountId -> account name; empty when the account list is unavailable (S15-11c). */
  names: ReadonlyMap<string, string>;
}>) {
  const t = useTranslations('inbox');
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const canPickStaff = can(me, 'user.manage');
  const canPickTag = can(me, 'customer.view');
  const staff = useAssigneeOptions(canPickStaff);
  const tags = useCustomerTagDefs(canPickTag);

  const setParam = (key: FilterParam, value: string) => {
    const params = new URLSearchParams(search);
    if (value) params.set(key, value);
    else params.delete(key);
    router.replace(`${pathname}?${inboxQueryString(parseInboxFilters(params, tabs))}`, {
      scroll: false,
    });
  };
  const toggle = (key: 'unread' | 'sla', value: string, on: boolean) =>
    setParam(key, on ? '' : value);

  return (
    <div className="flex flex-col gap-2">
      <SearchField
        key={filters.q ?? ''}
        value={filters.q ?? ''}
        onCommit={(v) => setParam('q', v)}
      />
      <div className="flex gap-2 overflow-x-auto pb-1">
        <select
          aria-label={t('filter.status')}
          value={filters.status ?? ''}
          onChange={(event) => setParam('status', event.target.value)}
          className={selectClass}
        >
          <option value="">{t('filter.allStatuses')}</option>
          {INBOX_CONVERSATION_STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(`status.${s}`)}
            </option>
          ))}
        </select>
        {accounts.length >= 2 ? (
          <select
            aria-label={t('filter.account')}
            value={filters.account ?? ''}
            onChange={(event) => setParam('account', event.target.value)}
            className={selectClass}
          >
            <option value="">{t('filter.allAccounts')}</option>
            {channelFilterOptions(names, accounts).map((a) => (
              <option key={a.channelAccountId} value={a.channelAccountId}>
                {a.label}
              </option>
            ))}
          </select>
        ) : null}
        <Button
          variant={filters.unread ? 'default' : 'outline'}
          aria-pressed={filters.unread === true}
          onClick={() => toggle('unread', '1', filters.unread === true)}
        >
          {t('filter.unread')}
        </Button>
        <Button
          variant={filters.overdue ? 'default' : 'outline'}
          aria-pressed={filters.overdue === true}
          onClick={() => toggle('sla', 'overdue', filters.overdue === true)}
        >
          {t('filter.overdue')}
        </Button>
        <select
          aria-label={t('filter.assignee')}
          value={filters.assignee ?? ''}
          onChange={(event) => setParam('assignee', event.target.value)}
          className={selectClass}
        >
          <option value="">{t('filter.allAssignees')}</option>
          <option value={me.user.id}>{t('filter.mine')}</option>
          {canPickStaff
            ? (staff.data ?? [])
                .filter((person) => person.id !== me.user.id)
                .map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.fullName}
                  </option>
                ))
            : null}
        </select>
        {canPickTag ? (
          <select
            aria-label={t('filter.tag')}
            value={filters.tag ?? ''}
            onChange={(event) => setParam('tag', event.target.value)}
            className={selectClass}
          >
            <option value="">{t('filter.allTags')}</option>
            {(tags.data ?? []).map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
          </select>
        ) : null}
      </div>
    </div>
  );
}

/** Search box: the URL changes on Enter or when the field is cleared, never on every keystroke. */
function SearchField({
  value,
  onCommit,
}: Readonly<{ value: string; onCommit: (value: string) => void }>) {
  const t = useTranslations('inbox');
  const [text, setText] = useState(value);
  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        onCommit(text.trim());
      }}
    >
      <input
        type="search"
        enterKeyHint="search"
        maxLength={100}
        value={text}
        aria-label={t('filter.search')}
        placeholder={t('filter.searchPlaceholder')}
        onChange={(event) => {
          setText(event.target.value);
          if (event.target.value === '') onCommit('');
        }}
        className={cn(selectClass, 'w-full max-w-none')}
      />
    </form>
  );
}
