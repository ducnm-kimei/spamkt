'use client';
import { customerListName } from '@spamkt/shared';
import { UserRound } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import {
  CreateAppointmentButton,
  CustomerAppointmentsCard,
} from '@/components/appointments/customer-appointments-card';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import type { components } from '@/lib/api/schema';
import { can, useMe } from '@/lib/auth/use-me';
import { useCustomerNotes, useCustomerSummary } from '@/lib/inbox/customer';
import { conversationAvatarOf } from '@/lib/inbox/model';
import { BookingLinkButton } from './booking-link-button';
import { PortalCodeSendButton } from './portal-code-send-button';
import { AssigneeSection } from './assignee-section';
import { CustomerTagsEditor } from './customer-tags-editor';

type Detail = components['schemas']['ConversationDetailDto'];

// S3-17h: the "Người phụ trách" section sits under the info block (panel and sheet).
// S3-17i; US-INB-11; brainstorm §3.9; invariants 2, 7: with customer.view the tags, tier, stage and
// the newest customer notes come from GET /customers/{id} and its timeline; without it (or on a
// 403/404) only the conversation detail shows. Never skin/health data. S3-18c: with customer.view
// a link opens the full profile.
export function CustomerPanel({
  conversation,
  conversationId,
}: Readonly<{ conversation: Detail; conversationId: string }>) {
  const t = useTranslations('inbox');
  const me = useMe();
  const customer = conversation.customer;
  const canView = me.data !== undefined && can(me.data, 'customer.view');
  const summary = useCustomerSummary(customer?.id ?? null, canView);
  const notes = useCustomerNotes(customer?.id ?? null, canView);
  if (!customer) return null;
  const profile = summary.data;
  // S35-01c: the list name rule over the profile; initials never come from the code label.
  const own = profile ? customerListName(profile) : null;
  const name =
    own?.label ??
    customer.displayName ??
    conversation.name ??
    t(conversation.threadType === 'group' ? 'unnamedGroup' : 'unknownName');
  const avatar = conversationAvatarOf({
    threadType: conversation.threadType,
    name: own?.label ? own.baseName : conversation.avatarName,
  });
  const fields: [string, string | null][] = [
    [t('customer.account'), conversation.channelAccount.displayName],
  ];
  return (
    <>
      <div className="relative flex flex-col items-center gap-1 px-4 pt-5 pb-4 text-center">
        <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[55px] bg-brand-soft" />
        <div className="relative">
          <Avatar
            src={conversation.avatarUrl ?? profile?.avatarUrl ?? null}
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
        {customer.optedOut ? <Badge tone="warning">{t('optOut.label')}</Badge> : null}
        {canView ? (
          <Link
            href={`/khach-hang/${customer.id}`}
            className="inline-flex min-h-11 items-center text-sm font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          >
            {t('customer.openProfile')}
          </Link>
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
        {profile ? (
          <dl className="flex w-full flex-col gap-3 text-left text-sm">
            <div>
              <dt className="mb-1 text-xs text-ink-muted">{t('customer.tags')}</dt>
              <dd>
                <CustomerTagsEditor
                  customerId={profile.id}
                  summaryId={customer.id}
                  tags={profile.tags}
                  canEdit={profile.canEdit}
                />
              </dd>
            </div>
            <div>
              <dt className="text-xs text-ink-muted">{t('customer.tier')}</dt>
              <dd>{t(`customer.tierValue.${profile.tier}`)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-muted">{t('customer.stage')}</dt>
              <dd>{t(`customer.stageValue.${profile.stage}`)}</dd>
            </div>
            {notes.data && notes.data.length > 0 ? (
              <div>
                <dt className="mb-1 text-xs text-ink-muted">{t('customer.notes')}</dt>
                <dd>
                  <ul className="flex flex-col gap-2">
                    {notes.data.map((note) => (
                      <li key={note.id} className="line-clamp-3 whitespace-pre-wrap">
                        {note.body}
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </div>
      <div className="flex w-full flex-col gap-3 px-4 pb-4 text-left">
        <BookingLinkButton conversationId={conversationId} canSend={conversation.canSend} />
        {conversation.threadType === 'user' ? (
          <PortalCodeSendButton
            conversationId={conversationId}
            customerId={customer.id}
            customerName={name}
            canSend={conversation.canSend}
          />
        ) : null}
        <CreateAppointmentButton
          customer={{ id: customer.id, name: customer.displayName }}
          branchId={conversation.branchId}
        />
        <CustomerAppointmentsCard
          customerId={customer.id}
          viewAllHref={canView ? '/khach-hang/' + customer.id : undefined}
        />
      </div>
      <AssigneeSection conversationId={conversationId} />
    </>
  );
}
