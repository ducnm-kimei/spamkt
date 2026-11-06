'use client';
// Hộp chat (S2-17; brainstorm D1, D2): the list column beside the open conversation. Below `md`
// one of the two shows: the list on /hop-chat, the conversation on /hop-chat/<id>. Without
// chat.view (display only: the API checks it): the 403 page and no inbox request at all.
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { ForbiddenPage } from '@/components/app/status-page';
import { ConversationList } from '@/components/inbox/conversation-list';
import { can, useMe } from '@/lib/auth/use-me';
import { cn } from '@/lib/utils';

export default function InboxLayout({ children }: Readonly<{ children: ReactNode }>) {
  const me = useMe();
  const { id } = useParams();
  if (!me.data) return null;
  if (!can(me.data, 'chat.view')) return <ForbiddenPage />;
  const activeId = typeof id === 'string' ? id : null;
  return (
    <div className="flex min-h-0 flex-1">
      <div
        className={cn(
          'min-h-0 w-full flex-col border-line md:flex md:w-80 md:shrink-0 md:border-r',
          activeId ? 'hidden' : 'flex',
        )}
      >
        <ConversationList activeId={activeId} />
      </div>
      <div className={cn('min-h-0 min-w-0 flex-1 flex-col', activeId ? 'flex' : 'hidden md:flex')}>
        {children}
      </div>
    </div>
  );
}
