// Raw zca-js listener payload → shared InboundEvent (CLAUDE.md invariants 4, 5, 7; ADR 0001).
// Pure: no SDK import, no I/O, no logging; mapping follows docs/research/zca-spike/src/main.ts.
// Never drops silently (invariant 4): an unmapped type or a bad cosmetic field degrades to null or
// `unknown`; only a missing identity field rejects, and the caller then keeps the raw payload (the
// ingestion stream of S0-10f stores it before normalizing) and dead-letters it under that reason.
import {
  inboundMessageSchema,
  inboundRecallSchema,
  UNKNOWN_MSG_TYPE,
  type AccountScope,
  type Attachment,
  type InboundMessage,
  type InboundRecall,
} from '@spamkt/shared';

type RawId = string | number;

/** The subset of a zca-js 2.2.0 `Message` (`message`, `old_messages` items) we read. */
export interface RawZcaMessage {
  /** zca-js `ThreadType`: 0 = user, 1 = group. */
  type: number;
  threadId: RawId;
  isSelf: boolean;
  data: {
    msgId?: RawId;
    cliMsgId?: RawId;
    uidFrom?: RawId;
    dName?: unknown;
    msgType?: unknown;
    ts?: RawId; // epoch milliseconds, usually as a string
    content?: unknown;
    quote?: { globalMsgId?: RawId } | null;
  };
}

/** The subset of a zca-js 2.2.0 `Undo` (`undo` listener event) we read. */
export interface RawZcaUndo {
  type?: number;
  isGroup?: boolean;
  threadId: RawId;
  isSelf: boolean;
  data: Pick<RawZcaMessage['data'], 'msgId' | 'uidFrom' | 'ts'> & {
    content?: { globalMsgId?: RawId; cliMsgId?: RawId } | null;
  };
}

/** Trusted scope from the gateway config (never the payload) and the gateway's UTC receive time. */
export type NormalizeScope = Pick<AccountScope, 'tenantId' | 'channelAccountId'> & {
  receivedAt: string;
};

// Stable machine codes, safe to log, never payload text. Only identity and scope fields reject: a
// missing sender, name, type, content or ts degrades to null or `unknown`.
export type NormalizeRejection =
  'missing_msg_id' | 'missing_thread_id' | 'missing_recalled_msg_id' | 'schema_mismatch';

/**
 * `supported: false` = a msgType we do not interpret, kept with its type but no text/attachment.
 * `ok: false` is never a silent drop: the caller must dead-letter the raw payload with `reason`.
 */
export type NormalizeResult<T> =
  { ok: true; event: T; supported: boolean } | { ok: false; reason: NormalizeRejection };

/** Message types seen in the spike (REPORT.md item 2), plus link previews (`chat.recommended`). */
export const SUPPORTED_MSG_TYPES = [
  'webchat',
  'chat.sticker',
  'chat.photo',
  'chat.video.msg',
  'share.file',
  'chat.voice',
  'chat.recommended',
] as const;
const MEDIA_TYPES = new Set<string>(SUPPORTED_MSG_TYPES.slice(2));

function toId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  const id = typeof value === 'string' ? value.trim() : '';
  return id.length > 0 && id.length <= 128 ? id : null;
}

function toUtc(value: unknown): string | null {
  const ms = typeof value === 'string' && /^\d{1,15}$/.test(value.trim()) ? Number(value) : value;
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toText(value: unknown, max = 10_000): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

/** Only absolute http(s) URLs survive; anything else (javascript:, relative, garbage) is dropped. */
function toUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

function toParams(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const params = typeof value === 'string' ? value : JSON.stringify(value);
  return params.length <= 4_000 ? params : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Content = { text: string | null; attachment: Attachment | null; supported: boolean };
const UNSUPPORTED: Content = { text: null, attachment: null, supported: false };

function mapContent(msgType: string, content: unknown): Content {
  if (msgType === 'webchat') {
    return typeof content === 'string'
      ? { text: toText(content), attachment: null, supported: true }
      : UNSUPPORTED;
  }
  if (!isRecord(content)) return UNSUPPORTED;
  if (msgType === 'chat.sticker') {
    // A sticker has no CDN link of its own, only catalogue ids.
    const params = toParams({ id: content.id, catId: content.catId, type: content.type });
    const attachment = { href: null, thumb: null, description: null, params };
    return { text: null, attachment, supported: true };
  }
  if (!MEDIA_TYPES.has(msgType)) return UNSUPPORTED;
  return {
    // `title` is the file name for share.file and the page title for a link (spike).
    text: toText(content.title),
    attachment: {
      href: toUrl(content.href),
      thumb: toUrl(content.thumb),
      description: toText(content.description),
      params: toParams(content.params),
    },
    supported: true,
  };
}

type Envelope = Pick<InboundMessage, 'externalEventId' | 'threadId' | 'senderUid' | 'ts'>;

/** Identity fields every event needs; the first missing one is the rejection reason. */
function envelope(
  threadId: unknown,
  d: { msgId?: unknown; uidFrom?: unknown; ts?: unknown },
): Envelope | NormalizeRejection {
  const externalEventId = toId(d.msgId);
  if (!externalEventId) return 'missing_msg_id';
  const thread = toId(threadId);
  if (!thread) return 'missing_thread_id';
  // A missing or invalid provider ts is null: the event is ordered by `ts ?? receivedAt`.
  return { externalEventId, threadId: thread, senderUid: toId(d.uidFrom), ts: toUtc(d.ts) };
}

function result<T>(
  parsed: { success: true; data: T } | { success: false },
  supported: boolean,
): NormalizeResult<T> {
  // The zod error is dropped on purpose: its issues can echo payload values.
  return parsed.success
    ? { ok: true, event: parsed.data, supported }
    : { ok: false, reason: 'schema_mismatch' };
}

/**
 * Normalizes a `message` or `old_messages` item. `origin` is provisional: `customer` for inbound,
 * `other_device` for a self echo until the echo correlator (origin.ts) matches one of our sends.
 */
export function normalizeMessage(
  scope: NormalizeScope,
  raw: RawZcaMessage,
): NormalizeResult<InboundMessage> {
  const d = isRecord(raw.data) ? raw.data : {};
  const env = envelope(raw.threadId, d);
  if (typeof env === 'string') return { ok: false, reason: env };

  const rawType = typeof d.msgType === 'string' ? d.msgType.trim().slice(0, 64) : '';
  const msgType = rawType || UNKNOWN_MSG_TYPE;
  const { text, attachment, supported } = mapContent(msgType, d.content);
  const isSelf = raw.isSelf === true;
  const parsed = inboundMessageSchema.safeParse({
    type: 'message',
    ...scope,
    ...env,
    cliMsgId: toId(d.cliMsgId),
    threadType: raw.type === 1 ? 'group' : 'user',
    senderName: toText(d.dName, 256),
    direction: isSelf ? 'outbound' : 'inbound',
    origin: isSelf ? 'other_device' : 'customer',
    externalMessageId: null,
    msgType,
    quoteMsgId: isRecord(d.quote) ? toId(d.quote.globalMsgId) : null,
    text,
    attachment,
  });
  return result(parsed, supported);
}

/** Normalizes an `undo`: `content.globalMsgId` is the recalled message's msgId (spike item 10). */
export function normalizeUndo(
  scope: NormalizeScope,
  raw: RawZcaUndo,
): NormalizeResult<InboundRecall> {
  const d = isRecord(raw.data) ? raw.data : {};
  const env = envelope(raw.threadId, d);
  if (typeof env === 'string') return { ok: false, reason: env };

  const recalledMsgId = isRecord(d.content) ? toId(d.content.globalMsgId) : null;
  if (!recalledMsgId) return { ok: false, reason: 'missing_recalled_msg_id' };

  const parsed = inboundRecallSchema.safeParse({
    type: 'recall',
    ...scope,
    ...env,
    recalledMsgId,
    threadType: raw.type === 1 || raw.isGroup === true ? 'group' : 'user',
    isSelf: raw.isSelf === true,
  });
  return result(parsed, true);
}
