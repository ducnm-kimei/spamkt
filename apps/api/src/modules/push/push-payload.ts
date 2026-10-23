// Web Push payload builder (CLAUDE.md invariant 7; WSM REPORT §2 lessons 5 and 6). Pure: the
// caller states privacy explicitly. With privacy on, the payload has no sender and no message text
// at all (not merely hidden by the service worker): the push service and the lock screen only ever
// see the generic copy. A payload never carries a URL; the service worker builds the click target
// itself from `kind` and the UUID `id`. Tenant privacy settings and real conversations are S3 work.
import { randomUUID } from 'node:crypto';

/** Notification kinds the service worker accepts (a whitelist on both sides). */
export const PUSH_KINDS = ['diagnostic'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** Payload shape version; the worker ignores versions it does not know. */
export const PUSH_PAYLOAD_VERSION = 1;
export const PUSH_TITLE_MAX = 80;
export const PUSH_BODY_MAX = 160;

/** Generic copy: the whole notification when privacy is on, the fallback otherwise. */
export const GENERIC_PUSH_TITLE = 'spamkt';
export const GENERIC_PUSH_BODY = 'Bạn có thông báo mới';

export interface PushPayloadInput {
  readonly kind: PushKind;
  /** UUID the worker revalidates before building its click target. */
  readonly id: string;
  /** Required: true omits every preview field from the payload. */
  readonly privacy: boolean;
  /** Shown only when privacy is off; cleaned and bounded, generic copy when empty. */
  readonly preview?: { readonly sender?: unknown; readonly text?: unknown };
}

export interface PushPayload {
  readonly v: typeof PUSH_PAYLOAD_VERSION;
  readonly kind: PushKind;
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * WSM's safeText: strings only, control characters and whitespace runs collapsed to one space,
 * trimmed, cut to `max` characters (code points, so no split surrogate pair); else the fallback.
 */
export function safeText(value: unknown, max: number, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  const text = value.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ').trim();
  if (text === '') return fallback;
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max - 1).join('');
  return `${cut.trimEnd()}…`;
}

export function buildPushPayload(input: PushPayloadInput): PushPayload {
  if (!(PUSH_KINDS as readonly string[]).includes(input.kind) || !UUID.test(input.id)) {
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
