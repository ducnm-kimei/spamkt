'use client';
import { UserRound } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';
import type { components } from '@/lib/api/schema';
import { conversationAvatarOf } from '@/lib/inbox/model';
import { AssigneeSection } from './assignee-section';

type Detail = components['schemas']['ConversationDetailDto'];

// S3-17h: the "Người phụ trách" section sits under the info block (panel and sheet).
export function CustomerPanel({
  conversation,
  conversationId,
}: Readonly<{ conversation: Detail; conversationId: string }>) {
  const t = useTranslations('inbox');
  const customer = conversation.customer;
  if (!customer) return null;
  const name = customer.displayName ?? conversation.name ?? t('unknownName');
  const avatar = conversationAvatarOf({ ...conversation, name });
  const fields: [string, string | null][] = [
    [t('customer.primaryBranch'), customer.primaryBranchName],
    [t('customer.account'), conversation.channelAccount.displayName],
  ];
  return (
    <>
      <div className="relative flex flex-col items-center gap-1 px-4 pt-5 pb-4 text-center">
        <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[55px] bg-brand-soft" />
        <div className="relative">
          <Avatar
            name={avatar.kind === 'initials' ? avatar.name : ''}
            icon={avatar.kind === 'initials' ? undefined : UserRound}
            size="lg"
            decorative
          />
        </div>
        <h3 className="text-base font-semibold">{name}</h3>
        {customer.phone !== null ? (
          <p className="text-sm text-ink-muted">{customer.phone}</p>
        ) : null}
        <dl className="mt-4 flex w-full flex-col gap-3 border-t border-line pt-3 text-left text-sm">
          {fields.map(([label, value]) =>
            value === null ? null : (
              <div key={label}>
                <dt className="text-xs text-ink-muted">{label}</dt>
                <dd className="break-words">{value}</dd>
              </div>
            ),
          )}
        </dl>
      </div>
      <AssigneeSection conversationId={conversationId} />
    </>
  );
}
