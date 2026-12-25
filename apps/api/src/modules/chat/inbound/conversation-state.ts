import type { MessageOrigin } from '@spamkt/shared';
import type { CONVERSATION_STATUSES, MESSAGE_CONTENT_KINDS } from '../../../db/schema/index.js';

type Direction = 'inbound' | 'outbound';
export interface ConversationState {
  status: (typeof CONVERSATION_STATUSES)[number];
  statusAt: string;
  lastMessageAt: string;
  lastMessageId: string | null;
  lastMessagePreview: string | null;
  lastMessageDirection: Direction | null;
  lastInboundAt: string | null;
}
export function contentKindOf(msgType: string): (typeof MESSAGE_CONTENT_KINDS)[number] {
  switch (msgType) {
    case 'webchat':
      return 'text';
    case 'chat.sticker':
      return 'sticker';
    case 'chat.photo':
      return 'photo';
    case 'chat.video.msg':
      return 'video';
    case 'share.file':
      return 'file';
    case 'chat.voice':
      return 'voice';
    case 'chat.recommended':
      return 'link';
    default:
      return 'unsupported';
  }
}
/** The shared page of a link preview: an absolute http(s) URL of at most 2000 characters, else
 * null (the gateway already drops others; checked again, as the DB does). */
export function linkUrlOf(href: string | null | undefined): string | null {
  const url = href ? URL.parse(href) : null;
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  return url.href.length <= 2000 ? url.href : null;
}
export function messageTime(
  ts: string | null,
  receivedAt: string,
): { sentAt: string; outOfWindow: boolean } {
  const received = new Date(receivedAt);
  const previousMonth = new Date(received);
  previousMonth.setUTCDate(1);
  previousMonth.setUTCHours(0, 0, 0, 0);
  previousMonth.setUTCMonth(previousMonth.getUTCMonth() - 1);
  // messages partitions exist from the previous UTC month to +3 (erd.md decision 17).
  const sent = ts === null ? NaN : Date.parse(ts);
  const inWindow = sent >= previousMonth.getTime() && sent <= received.getTime() + 600_000;
  return { sentAt: inWindow ? ts! : receivedAt, outOfWindow: ts !== null && !inWindow };
}
export function messageSentAt(ts: string | null, receivedAt: string): string {
  return messageTime(ts, receivedAt).sentAt;
}
export function previewOf(text: string | null): string | null {
  return text?.trim() ? [...text].slice(0, 100).join('') : null;
}
export function nextConversation(
  current: ConversationState | null,
  msg: {
    id: string;
    sentAt: string;
    origin: MessageOrigin;
    direction: Direction;
    preview: string | null;
  },
): ConversationState | null {
  const next: ConversationState = current
    ? { ...current }
    : {
        status: msg.direction === 'inbound' ? 'new' : 'waiting',
        statusAt: msg.sentAt,
        lastMessageAt: msg.sentAt,
        lastMessageId: msg.id,
        lastMessagePreview: msg.preview,
        lastMessageDirection: msg.direction,
        lastInboundAt: msg.origin === 'customer' ? msg.sentAt : null,
      };
  if (!current) return next;
  const sent = Date.parse(msg.sentAt);
  // S34-01a: a thread opened by staff has no message yet and last_message_at is its open time, so
  // its first message may be older (backfill) and is still the last one. While it waits, that
  // message also sets the status and its time, so later backfilled messages compare with a message
  // and not with the opening.
  const empty = current.lastMessageId === null;
  if (
    empty ||
    sent > Date.parse(current.lastMessageAt) ||
    (sent === Date.parse(current.lastMessageAt) && msg.id > (current.lastMessageId ?? ''))
  ) {
    next.lastMessageAt = msg.sentAt;
    next.lastMessageId = msg.id;
    next.lastMessagePreview = msg.preview;
    next.lastMessageDirection = msg.direction;
  }
  if (
    msg.origin === 'customer' &&
    (current.lastInboundAt === null || sent > Date.parse(current.lastInboundAt))
  )
    next.lastInboundAt = msg.sentAt;
  const firstOfWaiting = empty && current.status === 'waiting';
  if (firstOfWaiting || sent > Date.parse(current.statusAt)) {
    if (msg.origin === 'staff' || msg.origin === 'other_device') next.status = 'waiting';
    else if (msg.origin === 'customer') {
      if (current.status === 'done') next.status = 'new';
      else if (current.status === 'waiting') next.status = 'open';
    }
    if (firstOfWaiting || next.status !== current.status) next.statusAt = msg.sentAt;
  }
  return Object.keys(next).some(
    (key) => next[key as keyof ConversationState] !== current[key as keyof ConversationState],
  )
    ? next
    : null;
}
