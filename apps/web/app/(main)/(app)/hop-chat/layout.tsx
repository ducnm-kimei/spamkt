'use client';
// Hộp chat (S2-17; brainstorm D1, D2): the list column beside the open conversation. On phones
// one of the two shows: the list on /hop-chat, the conversation on /hop-chat/<id>. Without
// chat.view (display only: the API checks it): the 403 page and no inbox request at all.
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { PageHeading } from '@/components/ui/page-heading';
import { ForbiddenPage } from '@/components/app/status-page';
import { ConversationList } from '@/components/inbox/conversation-list';
import { InboxAlerts } from '@/components/inbox/inbox-alerts';
import { can, useMe } from '@/lib/auth/use-me';
import { useInboxRealtime } from '@/lib/inbox/realtime';
import { usePushPresence } from '@/lib/push/presence';
import { cn } from '@/lib/utils';

export default function InboxLayout({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('inbox');
  const me = useMe();
  const { id } = useParams();
  const activeId = typeof id === 'string' ? id : null;
  const allowed = me.data !== undefined && can(me.data, 'chat.view');
  // S2-17e: live list, open conversation and catch-up after a reconnect.
  useInboxRealtime(allowed ? activeId : null);
  // S3-19b: the open conversation, while the tab is visible, lowers this user's own pushes.
  usePushPresence(allowed ? activeId : null);
  if (!me.data) return null;
  if (!allowed) return <ForbiddenPage />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-5 phone:px-[18px]">
        <PageHeading eyebrow={t('heading.eyebrow')} title={t('heading.title')} />
      </div>
      <InboxAlerts me={me.data} />
      <div className="grid min-h-0 flex-1 grid-cols-[290px_minmax(0,1fr)] overflow-hidden rounded-card border border-line bg-surface-raised min-[761px]:min-h-[530px] min-[1600px]:grid-cols-[320px_minmax(0,1fr)] min-[1101px]:max-[1350px]:grid-cols-[255px_minmax(0,1fr)] min-[761px]:max-[1100px]:grid-cols-[260px_minmax(0,1fr)] phone:grid-cols-1 phone:rounded-none phone:border-x-0">
        <div
          className={cn(
            'flex min-h-0 flex-col border-r border-line phone:border-r-0',
            activeId && 'phone:hidden',
          )}
        >
          <ConversationList activeId={activeId} />
        </div>
        <div
          className={cn('flex min-h-0 min-w-0 flex-col bg-surface', !activeId && 'phone:hidden')}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
