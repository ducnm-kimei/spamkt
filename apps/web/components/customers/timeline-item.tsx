// S3-18f; US-CUS-07; brainstorm §3.8; invariants 2, 7: one timeline item, plain text only (no
// markup is ever interpreted). A skin/health item shows its fixed title and nothing else.
import type { ProfileChange, TimelineItem } from '@spamkt/shared';
import {
  CalendarDays,
  ClipboardList,
  GitMerge,
  Megaphone,
  MessageCircle,
  Repeat,
  ShieldCheck,
  StickyNote,
  Undo2,
  UserCog,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import type { Appointment } from '@/lib/appointments/model';
import { timeOf } from '@/lib/customers/timeline';
import { formatVnd } from '@/lib/public-booking/model';

const APPOINTMENT_STATUSES = [
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'checked_in',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
] as const satisfies readonly Appointment['status'][];
const isAppointmentStatus = (status: string): status is Appointment['status'] =>
  APPOINTMENT_STATUSES.some((value) => value === status);

const ICONS: Record<TimelineItem['kind'], LucideIcon> = {
  appointment: CalendarDays,
  conversation_day: MessageCircle,
  internal_note: StickyNote,
  customer_note: StickyNote,
  assignee: UserCog,
  profile_change: UserRound,
  merge: GitMerge,
  consent: ShieldCheck,
  clinical: ClipboardList,
  campaign: Megaphone,
  order_return: Undo2,
  package_conversion: Repeat,
};

export function TimelineEntry({
  item,
  canOpenChat,
}: Readonly<{ item: TimelineItem; canOpenChat: boolean }>) {
  const t = useTranslations('customers.timeline');
  const tc = useTranslations('customers');
  const ta = useTranslations('appointments');
  const Icon = ICONS[item.kind];
  const change = (c: ProfileChange) => {
    if (c.field === 'tag') return t(`item.tag.${c.action}`, { tag: c.tag.name });
    if (c.field === 'tier') {
      const from = c.from === null ? '—' : tc(`tier.${c.from}`);
      return t('item.tier', { from, to: tc(`tier.${c.to}`) });
    }
    const from = c.from === null ? '—' : tc(`stage.${c.from}`);
    return t('item.stage', { from, to: tc(`stage.${c.to}`) });
  };
  let text: string;
  let chat: string | null = null;
  let appointment: string | null = null;
  switch (item.kind) {
    case 'appointment':
      appointment = item.id;
      text = isAppointmentStatus(item.status)
        ? t('item.appointmentWithStatus', {
            service: item.serviceName,
            status: ta(`status.${item.status}`),
          })
        : t('item.appointment', { service: item.serviceName });
      break;
    case 'conversation_day':
      text = t('item.conversation', {
        branch: item.branch.name,
        count: item.messageCount,
        preview: item.preview ?? '',
      });
      chat = item.conversationId;
      break;
    case 'internal_note':
      text = t('item.internalNote', { author: item.author.name, body: item.body });
      break;
    case 'customer_note':
      text = t('item.customerNote', { author: item.author.name, body: item.body });
      break;
    case 'assignee': {
      const parts = [
        t(`item.assignee.${item.action}`, {
          user: item.user.name,
          kind: tc(`assigneeKind.${item.assigneeKind}`),
        }),
      ];
      if (item.source === 'self_first_reply') parts.push(t('item.selfFirstReply'));
      if (item.actor) parts.push(t('item.by', { actor: item.actor.name }));
      text = parts.join(' · ');
      break;
    }
    case 'profile_change':
      text = item.changes.map(change).join('; ') + (item.actor ? ` · ${item.actor.name}` : '');
      break;
    case 'merge':
      text = t('item.merge', { actor: item.actor.name });
      break;
    case 'consent':
      text = t(`item.consent.${item.status}`, {
        version: item.textVersion,
        by: item.recordedBy.name,
      });
      break;
    case 'campaign': {
      const status = t(`item.campaignStatus.${item.status}`);
      text =
        item.campaignName === null
          ? t('item.campaignAnon', { status })
          : t('item.campaign', { name: item.campaignName, status });
      break;
    }
    case 'clinical':
      text = t('item.clinical');
      break;
    case 'order_return':
      text = t(`item.orderReturn.${item.handling ?? 'service'}`, {
        name: item.itemName,
        quantity: item.quantity,
        value: formatVnd(item.valueVnd),
      });
      break;
    case 'package_conversion':
      text = t(`item.conversion.${item.action}`, {
        sessions: item.sessions,
        service: item.serviceName,
        title: item.packageTitle,
        value: formatVnd(item.valueVnd),
      });
      break;
  }
  return (
    <li className="flex items-start gap-3 py-2">
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-sm break-words whitespace-pre-wrap">{text}</p>
        {item.kind === 'appointment' && item.source === 'walk_in' ? (
          <span className="self-start">
            <Badge tone="neutral">{ta('walkInBadge')}</Badge>
          </span>
        ) : null}
        {chat !== null && canOpenChat ? (
          <Link
            href={`/hop-chat/${chat}`}
            className="inline-flex min-h-11 items-center text-sm font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          >
            {t('openChat')}
          </Link>
        ) : null}
        {appointment !== null ? (
          <Link
            href={`/lich-hen?id=${appointment}`}
            className="inline-flex min-h-11 items-center text-sm font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          >
            {t('openAppointment')}
          </Link>
        ) : null}
      </div>
      <time dateTime={item.at} className="shrink-0 text-xs text-ink-muted">
        {timeOf(item.at)}
      </time>
    </li>
  );
}
