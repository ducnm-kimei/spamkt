'use client';

import type { ConversationListItem } from '@spamkt/shared';
import { UserRound, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import {
  conversationAvatarOf,
  CONVERSATION_STATUS_TONE,
  overdueMinutes,
  unreadLabel,
} from '@/lib/inbox/model';
import { cn } from '@/lib/utils';

export function ConversationRow({
  row,
  channelLabel,
  query,
  active,
  when,
  now,
}: Readonly<{
  row: ConversationListItem;
  /** The Zalo account name (S15-11c), or the branch name when names are unavailable. */
  channelLabel: string;
  query: string;
  active: boolean;
  when: (iso: string) => string;
  /** The list's one 60-second clock (no timer per row). */
  now: Date;
}>) {
  const t = useTranslations('inbox');
  const avatar = conversationAvatarOf({ threadType: row.threadType, name: row.avatarName });
  const unread = unreadLabel(row.unreadCount);
  // S3-17c; US-INB-14/15; brainstorm §3.7: the API's `slaOverdue`, minutes from `awaitingReplySince`.
  const overdue =
    row.slaOverdue &&
    row.awaitingReplySince !== null &&
    row.status !== 'done' &&
    row.threadType === 'user';
  return (
    <Link
      href={`/hop-chat/${row.id}?${query}`}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-full gap-3 border-b border-line px-3 py-3 hover:bg-surface',
        'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand',
        active && 'bg-brand-soft shadow-[inset_3px_0_var(--color-brand)]',
      )}
    >
      <Avatar
        decorative
        src={row.avatarUrl}
        name={avatar.kind === 'initials' ? avatar.name : ''}
        icon={
          avatar.kind === 'group' ? UsersRound : avatar.kind === 'person' ? UserRound : undefined
        }
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate font-semibold text-ink">
            {row.threadType === 'group' ? <span>{t('group')} </span> : null}
            {row.name ?? t(row.threadType === 'group' ? 'unnamedGroup' : 'unknownName')}
          </span>
          <time dateTime={row.lastMessageAt} className="shrink-0 text-xs text-ink-muted">
            {when(row.lastMessageAt)}
          </time>
        </span>
        <span className="truncate text-sm text-ink-muted">
          {row.lastMessageDirection === 'outbound' && row.lastMessagePreview ? (
            <span>{t('you')}</span>
          ) : null}
          <span>{row.lastMessagePreview ?? t('noPreview')}</span>
        </span>
        <span className="flex items-center gap-2 text-xs text-ink-muted">
          <span className="min-w-0 flex-1 truncate">{channelLabel}</span>
          <Badge tone={CONVERSATION_STATUS_TONE[row.status]}>{t(`status.${row.status}`)}</Badge>
          {overdue && row.awaitingReplySince ? (
            <Badge tone="danger">
              {t('sla.overdue', { minutes: overdueMinutes(row.awaitingReplySince, now) })}
            </Badge>
          ) : null}
          {unread ? (
            <span
              role="img"
              aria-label={t('unread', { count: unread })}
              className="shrink-0 rounded-full bg-brand px-2 text-xs font-semibold text-brand-ink"
            >
              {unread}
            </span>
          ) : null}
        </span>
      </span>
    </Link>
  );
}
