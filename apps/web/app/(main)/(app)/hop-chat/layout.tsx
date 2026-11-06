'use client';
// Hộp chat (S2-17; brainstorm D1, D2): the list column beside the open conversation. Below `md`
// one of the two shows: the list on /hop-chat, the conversation on /hop-chat/<id>. Without
// chat.view (display only: the API checks it): the 403 page and no inbox request at all.
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { ForbiddenPage } from '@/components/app/status-page';
import { ConversationList } from '@/components/inbox/conversation-list';
import { InboxAlerts } from '@/components/inbox/inbox-alerts';
import { can, useMe } from '@/lib/auth/use-me';
import { useInboxRealtime } from '@/lib/inbox/realtime';
import { cn } from '@/lib/utils';

export default function InboxLayout({ children }: Readonly<{ children: ReactNode }>) {
  const me = useMe();
  const { id } = useParams();
  const activeId = typeof id === 'string' ? id : null;
  const allowed = me.data !== undefined && can(me.data, 'chat.view');
  // S2-17e: live list, open conversation and catch-up after a reconnect.
  useInboxRealtime(allowed ? activeId : null);
  if (!me.data) return null;
  if (!allowed) return <ForbiddenPage />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <InboxAlerts me={me.data} />
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            'min-h-0 w-full flex-col border-line md:flex md:w-80 md:shrink-0 md:border-r',
            activeId ? 'hidden' : 'flex',
          )}
        >
          <ConversationList activeId={activeId} />
        </div>
        <div
          className={cn('min-h-0 min-w-0 flex-1 flex-col', activeId ? 'flex' : 'hidden md:flex')}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
