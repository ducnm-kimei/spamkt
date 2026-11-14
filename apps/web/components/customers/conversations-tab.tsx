// S3-18f; US-CUS-04; brainstorm §3.8; invariants 2, 7: the "Hội thoại" tab. Only what the profile
// already returned (already scoped by the server); no further API call.
import type { components } from '@/lib/api/schema';
import { CONVERSATION_STATUS_TONE } from '@/lib/inbox/model';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { useMe } from '@/lib/auth/use-me';
import { timeOf } from '@/lib/customers/timeline';
import { DISPLAY_TIME_ZONE } from '@spamkt/shared';

type Conversation = components['schemas']['CustomerConversationRefDto'];

const dayOf = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: DISPLAY_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
  }).format(new Date(iso));

export function ConversationsTab({
  conversations,
}: Readonly<{ conversations: readonly Conversation[] }>) {
  const t = useTranslations('customers.conversations');
  const ti = useTranslations('inbox');
  const me = useMe();
  const sorted = [...conversations].sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  if (sorted.length === 0) return <EmptyState title={t('empty')} description="" as="h2" />;
  return (
    <Card>
      <CardContent>
        <ul className="divide-y divide-line">
          {sorted.map((c) => {
            const branch = me.data?.branches.find((b) => b.id === c.branchId)?.name ?? t('branch');
            return (
              <li key={c.id} className="flex flex-wrap items-center gap-3 py-2">
                <span className="min-w-0 flex-1 text-sm font-medium break-words">
                  {t('title', { branch })}
                </span>
                <Badge tone={CONVERSATION_STATUS_TONE[c.status]}>{ti(`status.${c.status}`)}</Badge>
                <span className="text-xs text-ink-muted">
                  {t('last', { at: `${dayOf(c.lastMessageAt)} ${timeOf(c.lastMessageAt)}` })}
                </span>
                <Link
                  href={`/hop-chat/${c.id}`}
                  className="inline-flex min-h-11 items-center text-sm font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                >
                  {t('open')}
                </Link>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
