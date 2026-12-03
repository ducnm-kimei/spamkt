// Web Push payload builder (CLAUDE.md invariant 7; WSM REPORT §2.5, §2.6). Pure; privacy is explicit:
// on, the payload has no sender or text at all (push service and lock screen see generic copy). No
// URL ever: the worker builds the click target from `kind` and the UUID `id`. Tenant settings: S3.
import { randomUUID } from 'node:crypto';
import {
  APPOINTMENT_PUSH_KINDS,
  CAMPAIGN_PUSH_KINDS,
  INVENTORY_PUSH_KINDS,
  maskPhone,
  SHIFT_PUSH_KINDS,
} from '@spamkt/shared';
import { z } from 'zod';

/** Notification kinds the service worker accepts (a whitelist on both sides). */
export const PUSH_KINDS = [
  'diagnostic',
  'message',
  'queue',
  'mention',
  'assigned',
  'sla',
  ...APPOINTMENT_PUSH_KINDS,
  ...SHIFT_PUSH_KINDS,
  ...CAMPAIGN_PUSH_KINDS,
  ...INVENTORY_PUSH_KINDS,
] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
/** Business kinds (S3-15c): the same list as the shared PUSH_SETTING_KINDS (a test compares). */
export const NOTIFICATION_PUSH_KINDS = ['message', 'queue', 'mention', 'assigned', 'sla'] as const;
export type NotificationPushKind = (typeof NOTIFICATION_PUSH_KINDS)[number];
export type AppointmentPushKind = (typeof APPOINTMENT_PUSH_KINDS)[number];
export type ShiftPushKind = (typeof SHIFT_PUSH_KINDS)[number];
export type CampaignPushKind = (typeof CAMPAIGN_PUSH_KINDS)[number];
export type InventoryPushKind = (typeof INVENTORY_PUSH_KINDS)[number];
export type BusinessPushKind =
  NotificationPushKind | AppointmentPushKind | ShiftPushKind | CampaignPushKind | InventoryPushKind;

/** Payload shape version; the worker ignores versions it does not know. */
export const PUSH_PAYLOAD_VERSION = 1;
export const PUSH_TITLE_MAX = 80;
export const PUSH_BODY_MAX = 160;

/** Generic copy: the whole notification when privacy is on, the fallback otherwise. */
export const GENERIC_PUSH_TITLE = 'spamkt';
export const GENERIC_PUSH_BODY = 'Bạn có thông báo mới';

export interface PushPayloadInput {
  /** Diagnostic only: business payloads go through buildNotificationPayload (no preview text). */
  readonly kind: 'diagnostic';
  /** UUID the worker revalidates before building its click target. */
  readonly id: string;
  /** Required: true omits every preview field from the payload. */
  readonly privacy: boolean;
  /** Shown only when privacy is off; cleaned and bounded, generic copy when empty. */
  readonly preview?: { readonly sender?: unknown; readonly text?: unknown };
}

const uuid = z.uuid(); // the rule every other id check (and the service worker) uses
const graphemes = new Intl.Segmenter('vi', { granularity: 'grapheme' });

/**
 * WSM's safeText: strings only, NFC, format characters (\p{Cf}: bidi overrides, zero-width, BOM)
 * removed except ZWNJ/ZWJ and tags (emoji sequences, flags), controls and whitespace runs collapsed to one space,
 * trimmed, cut to `max` grapheme clusters (never splitting an emoji or a combining mark).
 */
export function safeText(value: unknown, max: number, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = value
    .normalize('NFC')
    .replace(/[^\P{Cf}\u200c-\u200d\u{e0020}-\u{e007f}]+/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  if (text === '') return fallback;
  const parts = Array.from(graphemes.segment(text), (part) => part.segment);
  if (parts.length <= max) return text;
  const cut = parts.slice(0, max - 1).join('');
  return `${cut.trimEnd()}…`;
}

export function buildPushPayload(input: PushPayloadInput) {
  if (input.kind !== 'diagnostic' || !uuid.safeParse(input.id).success) {
    throw new TypeError('invalid push payload input'); // fixed text: never echoes the input
  }
  const base = { v: PUSH_PAYLOAD_VERSION, kind: input.kind, id: input.id.toLowerCase() } as const;
  if (input.privacy) return { ...base, title: GENERIC_PUSH_TITLE, body: GENERIC_PUSH_BODY };
  return {
    ...base,
    title: safeText(input.preview?.sender, PUSH_TITLE_MAX, GENERIC_PUSH_TITLE),
    body: safeText(input.preview?.text, PUSH_BODY_MAX, GENERIC_PUSH_BODY),
  };
}

/** Fixed synthetic copy of the push check: no user input ever reaches a diagnostic payload. */
export const DIAGNOSTIC_PREVIEW = {
  sender: 'spamkt: kiểm tra push',
  text: 'Thông báo thử. Bấm để mở lại trang kiểm tra.',
} as const;

/** The diagnostic notification, serialised; `privacy` lets the push check show both variants. */
export function diagnosticPayload(privacy: boolean, id: string = randomUUID()): string {
  return JSON.stringify(
    buildPushPayload({ kind: 'diagnostic', id, privacy, preview: DIAGNOSTIC_PREVIEW }),
  );
}

// S3-15c (US-PUSH-03…07; brainstorm §3.3; invariant 7): business payloads. Privacy on: generic copy
// only, the name is never read. Off (Q-13 (b)): the customer name, format characters stripped
// before masking (a phone split by invisible characters is still masked), cut after masking, and
// fixed copy per kind. There is no content parameter: message or note text cannot get in.
/** Privacy on: `message`/`queue` follow the demo (Q-31 (a)); "tin nhắn" would be wrong for others. */
export const PRIVATE_PUSH_BODY: Readonly<Record<NotificationPushKind, string>> = {
  message: 'Bạn có tin nhắn mới',
  queue: 'Bạn có tin nhắn mới',
  mention: GENERIC_PUSH_BODY,
  assigned: GENERIC_PUSH_BODY,
  sla: GENERIC_PUSH_BODY,
};
/** Privacy off: fixed copy under the masked customer name. */
export const PUSH_KIND_BODY: Readonly<Record<NotificationPushKind, string>> = {
  message: 'Tin nhắn mới',
  queue: 'Tin nhắn mới',
  mention: 'Bạn được nhắc trong một ghi chú',
  assigned: 'Bạn được giao phụ trách khách này',
  sla: 'Hội thoại quá hạn trả lời',
};

// Invisible characters (format characters such as ZWJ/ZWNJ/ZWSP/BOM/bidi controls, and every other
// default-ignorable code point) are dropped from the name: they could split a phone number.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu;
// After NFKC (full-width digits become ASCII): 9+ digits with any run of whitespace, `._()-+` or
// combining marks between them. The two character classes are disjoint, so matching stays linear.
const PHONE_LIKE = /(?<![0-9])[+(]*[0-9](?:[\s._()\-+\p{M}]*[0-9]){8,}/gu;
const ANY_DIGIT = /\p{Nd}/gu;

/**
 * The customer name for a push title (invariant 7): NFKC, invisible characters removed, every
 * phone-like number masked by maskPhone (last 3 digits stay). Safety net: if 9 or more digits of
 * any script are still left (digits split by letters, non-ASCII digits), every digit is hidden.
 */
export function maskNameForPush(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.normalize('NFKC').replace(INVISIBLE, '');
  const masked = text.replace(PHONE_LIKE, (match) => {
    const d = match.replace(/[^0-9]/g, '');
    if (d.startsWith('84') && d.length >= 11) {
      return maskPhone(`+84${d.slice(2).replace(/^0+/, '')}`);
    }
    return maskPhone(d.startsWith('0') ? `+84${d.slice(1)}` : `+${d}`);
  });
  const digits = masked.match(ANY_DIGIT)?.length ?? 0;
  return digits >= 9 ? masked.replace(ANY_DIGIT, 'x') : masked;
}

export interface NotificationPayloadInput {
  readonly kind: NotificationPushKind;
  readonly conversationId: string;
  /** The note id, for `mention` only (required there, refused elsewhere). */
  readonly ref?: string;
  readonly privacy: boolean;
  readonly customerName?: string | null;
}

export function buildNotificationPayload(input: NotificationPayloadInput): string {
  const kinds: readonly string[] = NOTIFICATION_PUSH_KINDS;
  const mention = input.kind === 'mention';
  if (
    !kinds.includes(input.kind) ||
    !uuid.safeParse(input.conversationId).success ||
    mention !== (input.ref !== undefined) ||
    (mention && !uuid.safeParse(input.ref).success)
  ) {
    throw new TypeError('invalid push payload input'); // fixed text: never echoes the input
  }
  const base = {
    v: PUSH_PAYLOAD_VERSION,
    kind: input.kind,
    id: input.conversationId.toLowerCase(),
    ...(input.ref !== undefined && { ref: input.ref.toLowerCase() }),
  };
  if (input.privacy) {
    return JSON.stringify({
      ...base,
      title: GENERIC_PUSH_TITLE,
      body: PRIVATE_PUSH_BODY[input.kind],
    });
  }
  const name = maskNameForPush(safeText(input.customerName, 4 * PUSH_TITLE_MAX, ''));
  return JSON.stringify({
    ...base,
    title: safeText(name, PUSH_TITLE_MAX, GENERIC_PUSH_TITLE),
    body: PUSH_KIND_BODY[input.kind],
  });
}

export interface AppointmentPayloadInput {
  readonly kind: AppointmentPushKind;
  readonly appointmentId: string;
  readonly privacy: boolean;
  readonly customerName?: string | null;
}

const APPOINTMENT_PUSH_BODY: Readonly<Record<AppointmentPushKind, string>> = {
  appointment_pending: 'Có lịch hẹn chờ duyệt',
  appointment_pending_overdue: 'Lịch hẹn chờ duyệt quá hạn',
  appointment_assigned: 'Bạn được giao một lịch hẹn',
  appointment_proposal_failed: 'Khách xác nhận giờ đề xuất nhưng hết chỗ',
};

export function buildAppointmentPayload(input: AppointmentPayloadInput): string {
  if (
    !(APPOINTMENT_PUSH_KINDS as readonly string[]).includes(input.kind) ||
    !uuid.safeParse(input.appointmentId).success
  ) {
    throw new TypeError('invalid push payload input');
  }
  const base = {
    v: PUSH_PAYLOAD_VERSION,
    kind: input.kind,
    id: input.appointmentId.toLowerCase(),
  };
  if (input.privacy) {
    return JSON.stringify({ ...base, title: GENERIC_PUSH_TITLE, body: GENERIC_PUSH_BODY });
  }
  const name = maskNameForPush(safeText(input.customerName, 4 * PUSH_TITLE_MAX, ''));
  return JSON.stringify({
    ...base,
    title: safeText(name, PUSH_TITLE_MAX, GENERIC_PUSH_TITLE),
    body: APPOINTMENT_PUSH_BODY[input.kind],
  });
}

export interface SchedulePayloadInput {
  readonly kind: ShiftPushKind;
  readonly id: string;
  readonly privacy: boolean;
}

const SCHEDULE_PUSH_BODY: Readonly<Record<ShiftPushKind, string>> = {
  time_off_requested: 'Có yêu cầu nghỉ chờ duyệt',
  time_off_decided: 'Yêu cầu nghỉ của bạn đã được xử lý',
  shift_changed: 'Ca làm của bạn có thay đổi',
  appointments_affected: 'Có lịch hẹn cần xử lý do đổi ca hoặc nghỉ',
};

/** Ids and fixed copy only: no parameter carries a name, a reason or a phone number. */
export function buildSchedulePayload(input: SchedulePayloadInput): string {
  if (
    !(SHIFT_PUSH_KINDS as readonly string[]).includes(input.kind) ||
    !uuid.safeParse(input.id).success
  ) {
    throw new TypeError('invalid push payload input');
  }
  return JSON.stringify({
    v: PUSH_PAYLOAD_VERSION,
    kind: input.kind,
    id: input.id.toLowerCase(),
    title: GENERIC_PUSH_TITLE,
    body: input.privacy ? GENERIC_PUSH_BODY : SCHEDULE_PUSH_BODY[input.kind],
  });
}

export interface CampaignPayloadInput {
  readonly kind: CampaignPushKind;
  readonly id: string;
  readonly privacy: boolean;
}

const CAMPAIGN_PUSH_BODY: Readonly<Record<CampaignPushKind, string>> = {
  campaign_pending_approval: 'Có campaign chờ duyệt',
  campaign_decided: 'Campaign của bạn đã được xử lý',
  campaign_auto_paused: 'Có campaign tự tạm dừng',
  campaign_ending: 'Có campaign sắp kết thúc',
  campaign_ended: 'Có campaign đã kết thúc',
};

/** Id and fixed copy only: the campaign name is never a parameter, privacy on or off. */
export function buildCampaignPayload(input: CampaignPayloadInput): string {
  if (
    !(CAMPAIGN_PUSH_KINDS as readonly string[]).includes(input.kind) ||
    !uuid.safeParse(input.id).success
  ) {
    throw new TypeError('invalid push payload input');
  }
  return JSON.stringify({
    v: PUSH_PAYLOAD_VERSION,
    kind: input.kind,
    id: input.id.toLowerCase(),
    title: GENERIC_PUSH_TITLE,
    body: input.privacy ? GENERIC_PUSH_BODY : CAMPAIGN_PUSH_BODY[input.kind],
  });
}

const inventoryCount = z.int().min(0).max(99999);
const inventoryCounts = z.strictObject({
  lowStock: inventoryCount,
  expiring: inventoryCount,
  expired: inventoryCount,
  pendingIssues: inventoryCount,
});
export interface InventoryPayloadInput {
  readonly kind: InventoryPushKind;
  readonly id: string;
  readonly counts: z.infer<typeof inventoryCounts>;
  readonly privacy: boolean;
}

/** Counts only: no parameter carries a product name, code or lot. Validate even in privacy mode. */
export function buildInventoryPayload(input: InventoryPayloadInput): string {
  const parsed = inventoryCounts.safeParse(input.counts);
  if (input.kind !== 'inventory_alert' || !uuid.safeParse(input.id).success || !parsed.success) {
    throw new TypeError('invalid push payload input');
  }
  const { lowStock, expiring, expired, pendingIssues } = parsed.data;
  return JSON.stringify({
    v: PUSH_PAYLOAD_VERSION,
    kind: input.kind,
    id: input.id.toLowerCase(),
    title: GENERIC_PUSH_TITLE,
    body: input.privacy
      ? GENERIC_PUSH_BODY
      : `${lowStock} dưới mức, ${expiring} sắp hết hạn, ${expired} đã hết hạn${pendingIssues > 0 ? `, ${pendingIssues} cần xử lý` : ''}`,
  });
}
