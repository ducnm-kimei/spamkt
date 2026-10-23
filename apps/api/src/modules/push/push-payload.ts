// Web Push payload builder (CLAUDE.md invariant 7; WSM REPORT §2.5, §2.6). Pure; privacy is explicit:
// on, the payload has no sender or text at all (push service and lock screen see generic copy). No
// URL ever: the worker builds the click target from `kind` and the UUID `id`. Tenant settings: S3.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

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
  const kinds: readonly string[] = PUSH_KINDS;
  if (!kinds.includes(input.kind) || !uuid.safeParse(input.id).success) {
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
