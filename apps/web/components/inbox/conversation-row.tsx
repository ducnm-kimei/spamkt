'use client';

import type { ConversationListItem } from '@spamkt/shared';
import { UserRound, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { conversationAvatarOf, CONVERSATION_STATUS_TONE, unreadLabel } from '@/lib/inbox/model';
import { cn } from '@/lib/utils';

export function ConversationRow({
  row,
  query,
  active,
  when,
}: Readonly<{
  row: ConversationListItem;
  query: string;
  active: boolean;
  when: (iso: string) => string;
}>) {
  const t = useTranslations('inbox');
  const avatar = conversationAvatarOf(row);
  const unread = unreadLabel(row.unreadCount);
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
        name={avatar.kind === 'initials' ? avatar.name : ''}
        icon={
          avatar.kind === 'group' ? UsersRound : avatar.kind === 'person' ? UserRound : undefined
        }
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate font-semibold text-ink">
            {row.threadType === 'group' ? <span>{t('group')} </span> : null}
            {row.name ?? t('unknownName')}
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
          <span className="min-w-0 flex-1 truncate">{row.branchName}</span>
          <Badge tone={CONVERSATION_STATUS_TONE[row.status]}>{t(`status.${row.status}`)}</Badge>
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
