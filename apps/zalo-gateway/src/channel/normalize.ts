// Raw zca-js payload → shared InboundEvent (invariants 4, 5, 7; ADR 0001). Pure: no SDK, no I/O, no
// logging. Never drops silently (invariant 4): a bad cosmetic field degrades to null or `unknown`;
// only a missing identity field rejects, and the caller dead-letters the stored raw payload.
import {
  externalIdSchema,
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
  type?: number;
  isGroup?: boolean;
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
export interface RawZcaUndo extends Omit<RawZcaMessage, 'data'> {
  data: Pick<RawZcaMessage['data'], 'msgId' | 'uidFrom' | 'ts'> & {
    content?: { globalMsgId?: RawId; cliMsgId?: RawId } | null;
  };
}

/**
 * Trusted scope from the gateway config (never the payload) and the gateway's UTC receive time.
 * `selfUid` (the account's own uid, once known) marks the spa's own messages when `isSelf` is absent.
 */
export type NormalizeScope = Pick<AccountScope, 'tenantId' | 'channelAccountId' | 'selfUid'> & {
  receivedAt: string;
};

// Stable machine codes, safe to log, never payload text. Only identity and scope fields reject.
export type NormalizeRejection =
  | 'missing_msg_id'
  | 'missing_thread_id'
  | 'missing_thread_type'
  | 'missing_recalled_msg_id'
  | 'missing_self_flag'
  | 'schema_mismatch';

// `supported: false` = msgType kept but not interpreted. `ok: false` is never a silent drop: the
// caller dead-letters the raw payload with `reason`.
export type NormalizeResult<T> =
  { ok: true; event: T; supported: boolean } | { ok: false; reason: NormalizeRejection };

const MEDIA = [
  'chat.photo',
  'chat.video.msg',
  'share.file',
  'chat.voice',
  'chat.recommended',
] as const;
const MEDIA_TYPES = new Set<string>(MEDIA);
/** Message types seen in the spike (REPORT.md item 2), plus link previews (`chat.recommended`). */
export const SUPPORTED_MSG_TYPES = ['webchat', 'chat.sticker', ...MEDIA] as const;

/** A number is an id only when exact: a 19-digit uid as a JS number has already lost digits. */
function toId(value: unknown): string | null {
  const exact = typeof value !== 'number' || (Number.isSafeInteger(value) && value >= 0);
  const parsed = externalIdSchema.safeParse(typeof value === 'number' ? String(value) : value);
  return exact && parsed.success ? parsed.data : null;
}

function toUtc(value: unknown): string | null {
  const ms = typeof value === 'string' && /^\d{1,15}$/.test(value.trim()) ? Number(value) : value;
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 10_000) : null;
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

/**
 * Identity fields every event needs; the first missing one is the rejection reason. A message is the
 * spa's own when zca says so or its sender is the account itself. Without a boolean `isSelf`, a known
 * selfUid and sender, it is never guessed to be a customer's: the spa would become its own customer.
 */
function envelope(
  scope: NormalizeScope,
  raw: unknown,
):
  | { isSelf: boolean; fields: Record<string, unknown>; d: Record<string, unknown> }
  | NormalizeRejection {
  // Non-object input (null in an `old_messages` batch, a number) rejects; it never throws.
  if (!isRecord(raw)) return 'schema_mismatch';
  const d = isRecord(raw.data) ? raw.data : {};
  const externalEventId = toId(d.msgId);
  if (!externalEventId) return 'missing_msg_id';
  const threadId = toId(raw.threadId);
  if (!threadId) return 'missing_thread_id';
  // An unknown thread kind never defaults to 'user': a group would become a fake 1-1 customer.
  const group = raw.type === 1 || raw.isGroup === true;
  if (!group && raw.type !== 0 && raw.isGroup !== false) return 'missing_thread_type';
  const threadType = group ? 'group' : 'user';
  const senderUid = toId(d.uidFrom);
  const selfUid = toId(scope.selfUid);
  const isSelf = raw.isSelf === true || (selfUid !== null && senderUid === selfUid);
  if (!isSelf && raw.isSelf !== false && !(selfUid && senderUid)) return 'missing_self_flag';
  const { tenantId, channelAccountId, receivedAt } = scope;
  // A missing or invalid provider ts is null: the event is ordered by `ts ?? receivedAt`.
  const fields = { tenantId, channelAccountId, receivedAt, externalEventId, threadId, threadType };
  return { isSelf, fields: { ...fields, senderUid, ts: toUtc(d.ts) }, d };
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
  raw: unknown, // a RawZcaMessage, unchecked
): NormalizeResult<InboundMessage> {
  const head = envelope(scope, raw);
  if (typeof head === 'string') return { ok: false, reason: head };
  const { isSelf, fields, d } = head;

  const rawType = typeof d.msgType === 'string' ? d.msgType.trim().slice(0, 64) : '';
  const msgType = rawType || UNKNOWN_MSG_TYPE;
  const { text, attachment, supported } = mapContent(msgType, d.content);
  const parsed = inboundMessageSchema.safeParse({
    type: 'message',
    ...fields,
    cliMsgId: toId(d.cliMsgId),
    senderName: typeof d.dName === 'string' ? d.dName.slice(0, 256) : null,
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
  raw: unknown, // a RawZcaUndo, unchecked
): NormalizeResult<InboundRecall> {
  const head = envelope(scope, raw);
  if (typeof head === 'string') return { ok: false, reason: head };
  const { isSelf, fields, d } = head;

  const recalledMsgId = isRecord(d.content) ? toId(d.content.globalMsgId) : null;
  if (!recalledMsgId) return { ok: false, reason: 'missing_recalled_msg_id' };

  const parsed = inboundRecallSchema.safeParse({
    type: 'recall',
    ...fields,
    recalledMsgId,
    isSelf,
  });
  return result(parsed, true);
}
