// Raw zca-js payload → shared InboundEvent (invariants 4, 5, 7; ADR 0001). Pure: no SDK, no I/O, no
// logging. Never drops silently (invariant 4): a bad cosmetic field degrades to null or `unknown`;
// only a missing identity field rejects, and the caller dead-letters the stored raw payload.
import {
  clientOnlyEventId,
  inboundMessageSchema,
  inboundRecallSchema,
  UNKNOWN_MSG_TYPE,
  zcaFlag,
  type AccountScope,
  type Attachment,
  type InboundMessage,
  type InboundRecall,
  type MessageDelivery,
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
    /** Set by sync-convert.ts only: an own message the phone has no `msgId` for. */
    clientOnly?: boolean;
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
 * Trusted, reusable scope from the gateway config (never the payload). `selfUid` (the account's own
 * uid, once known) marks the spa's own messages when `isSelf` is absent. The receive time is not
 * part of it: every call passes its own `receivedAt`.
 */
export type NormalizeScope = Pick<AccountScope, 'tenantId' | 'channelAccountId' | 'selfUid'>;

// Stable machine codes, safe to log, never payload text. Only identity and scope fields reject. The
// runtime list is the single source of truth: the stream writer accepts exactly these as
// `rejection_code`.
export const NORMALIZE_REJECTIONS = [
  'missing_msg_id',
  'missing_thread_id',
  'missing_thread_type',
  'invalid_thread_type',
  'conflicting_thread_type',
  'missing_recalled_msg_id',
  'missing_self_flag',
  'schema_mismatch',
] as const;
export type NormalizeRejection = (typeof NORMALIZE_REJECTIONS)[number];

// `supported: false` = msgType kept but not interpreted. `truncated: true` = some content was cut or
// dropped (over the shared cap, a non-http(s) URL, params that cannot be serialized); the raw payload
// in the durable stream still has it. `ok: false` is never a silent drop: the caller dead-letters it.
export type NormalizeResult<T> =
  | { ok: true; event: T; supported: boolean; truncated: boolean }
  | { ok: false; reason: NormalizeRejection };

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

// Caps of the shared inbound schema in code points: text 20000, other optional text 2000. Text is
// passed whole (the schema cuts it by code point); a URL or params over the cap is dropped, since a
// cut one is broken. Either way the result is flagged `truncated`.
export const MAX_TEXT = 20_000;
const MAX_META = 2_000;
const MAX_SENDER_NAME = 256;
const MAX_MSG_TYPE = 64;

/** More than `max` code points, without spreading a huge string. */
const longerThan = (s: string, max: number) => [...s.slice(0, 2 * max + 2)].length > max;
/** First `max` code points: never splits a surrogate pair (an emoji). */
const cut = (s: string, max: number) => [...s.slice(0, 2 * max)].slice(0, max).join('');

// Zalo ids are positive integers. A string must be one; a number only when exact (a 19-digit uid as
// a JS number has already lost digits). "0", "-1", "abc", 1.5 → null.
function toId(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return /^[1-9]\d{0,127}$/.test(id) ? id : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads bounded fields; `truncated` records whether any was cut or dropped for length. */
function bounded() {
  const b = {
    truncated: false,
    /** Passed whole: the shared schema cuts it at `max` code points, so flag it when over. */
    text(value: unknown, max: number): string | null {
      if (typeof value !== 'string' || value.length === 0) return null;
      if (longerThan(value, max)) b.truncated = true;
      return value;
    },
    /** Only absolute http(s) URLs; any other (zalo:, tel:, relative, garbage) or over-long → dropped. */
    url(value: unknown): string | null {
      if (value === undefined || value === null || value === '') return null;
      const url = typeof value === 'string' ? URL.parse(value) : null;
      if (url && (url.protocol === 'https:' || url.protocol === 'http:')) return b.fits(url.href);
      return b.drop();
    },
    /** Opaque JSON string; over-long or unserializable (BigInt, cycle, throwing toJSON) → dropped. */
    params(value: unknown): string | null {
      if (value === undefined || value === null || value === '') return null;
      let params: unknown = value;
      try {
        if (typeof value !== 'string') params = JSON.stringify(value);
      } catch {
        return b.drop();
      }
      return typeof params === 'string' ? b.fits(params) : b.drop();
    },
    drop(): null {
      b.truncated = true;
      return null;
    },
    fits(value: string): string | null {
      if (!longerThan(value, MAX_META)) return value;
      b.truncated = true;
      return null;
    },
  };
  return b;
}
type Bounded = ReturnType<typeof bounded>;

type Content = { text: string | null; attachment: Attachment | null; supported: boolean };
const UNSUPPORTED: Content = { text: null, attachment: null, supported: false };

function mapContent(msgType: string, content: unknown, b: Bounded): Content {
  if (msgType === 'webchat') {
    return typeof content === 'string'
      ? { text: b.text(content, MAX_TEXT), attachment: null, supported: true }
      : UNSUPPORTED;
  }
  if (!isRecord(content)) return UNSUPPORTED;
  if (msgType === 'chat.sticker') {
    // A sticker has no CDN link of its own, only catalogue ids; without any it is not a sticker.
    const ids = { id: content.id, catId: content.catId, type: content.type };
    if (Object.values(ids).every((v) => v === undefined || v === null)) return UNSUPPORTED;
    const params = b.params(ids);
    if (!params) return UNSUPPORTED;
    const attachment = { href: null, thumb: null, description: null, params };
    return { text: null, attachment, supported: true };
  }
  if (!MEDIA_TYPES.has(msgType)) return UNSUPPORTED;
  return {
    // `title` is the file name for share.file and the page title for a link (spike).
    text: b.text(content.title, MAX_TEXT),
    attachment: {
      href: b.url(content.href),
      thumb: b.url(content.thumb),
      description: b.text(content.description, MAX_META),
      params: b.params(content.params),
    },
    supported: true,
  };
}

/**
 * A card Zalo makes by itself (someone's birthday, a new friend) offers to send a sticker. A card a
 * person made (a reminder) carries another action, and any doubt means a person.
 */
function isAutomaticCard(msgType: string, content: unknown): boolean {
  if (msgType !== 'chat.ecard' || !isRecord(content)) return false;
  let params: unknown = content.params;
  try {
    if (typeof params === 'string') params = JSON.parse(params);
  } catch {
    return false;
  }
  const actions = isRecord(params) ? params.actions : null;
  return (
    Array.isArray(actions) &&
    actions.length > 0 &&
    actions.every((a) => isRecord(a) && a.actionId === 'action.open.sendsticker')
  );
}

type ThreadKind = 'user' | 'group';

/** zca `type` (0/1) and `isGroup` must agree; a missing one defers to the other, never guessed. */
function threadKind(raw: Record<string, unknown>): ThreadKind | NormalizeRejection {
  const absent = (v: unknown) => v === undefined || v === null;
  const byType = raw.type === 0 ? 'user' : raw.type === 1 ? 'group' : null;
  const byFlag = raw.isGroup === false ? 'user' : raw.isGroup === true ? 'group' : null;
  if ((!byType && !absent(raw.type)) || (!byFlag && !absent(raw.isGroup))) {
    return 'invalid_thread_type';
  }
  if (byType && byFlag && byType !== byFlag) return 'conflicting_thread_type';
  return byType ?? byFlag ?? 'missing_thread_type';
}

type Envelope = {
  raw: Record<string, unknown>;
  d: Record<string, unknown>;
  fields: {
    tenantId: string;
    channelAccountId: string;
    receivedAt: string;
    externalEventId: string;
    threadId: string;
    threadType: ThreadKind;
    senderUid: string | null;
    ts: string | null;
  };
};

/** Identity fields every event needs; the first missing one is the rejection reason. */
function envelope(
  scope: NormalizeScope,
  raw: unknown,
  receivedAt: string,
): Envelope | NormalizeRejection {
  // Non-object input (null in an `old_messages` batch, a number) rejects; it never throws.
  if (!isRecord(raw)) return 'schema_mismatch';
  const d = isRecord(raw.data) ? raw.data : {};
  const threadId = toId(raw.threadId);
  const cliMsgId = toId(d.cliMsgId);
  const externalEventId =
    toId(d.msgId) ??
    (d.clientOnly === true && raw.isSelf === true && threadId && cliMsgId
      ? clientOnlyEventId(threadId, cliMsgId)
      : null);
  if (!externalEventId) return 'missing_msg_id';
  if (!threadId) return 'missing_thread_id';
  const threadType = threadKind(raw);
  if (threadType !== 'user' && threadType !== 'group') return threadType;
  const { tenantId, channelAccountId } = scope;
  // Epoch ms only (a positive integer); the shared schema makes it UTC, invalid → null, and the
  // event is ordered by `ts ?? receivedAt`.
  const ts = toId(d.ts);
  const fields = { tenantId, channelAccountId, receivedAt, externalEventId, threadId, threadType };
  return { raw, d, fields: { ...fields, senderUid: toId(d.uidFrom), ts } };
}

function result<T>(
  parsed: { success: true; data: T } | { success: false },
  supported: boolean,
  truncated = false,
): NormalizeResult<T> {
  // The zod error is dropped on purpose: its issues can echo payload values.
  return parsed.success
    ? { ok: true, event: parsed.data, supported, truncated }
    : { ok: false, reason: 'schema_mismatch' };
}

/**
 * Normalizes a `message` or `old_messages` item; `receivedAt` is the gateway's UTC receive time of
 * this event. `origin` is provisional: `customer` for inbound, `other_device` for a self echo until
 * the echo correlator matches one of our sends. An explicit zca flag `isSelf` (same parsing as
 * recalls: true/false, 1/0, '1'/'0', 'true'/'false') wins (a stale selfUid never overrides it); without one the sender is compared with `selfUid`, and when that is
 * impossible the message rejects (`missing_self_flag`) instead of making the spa its own customer.
 */
export function normalizeMessage(
  scope: NormalizeScope,
  raw: unknown, // a RawZcaMessage, unchecked
  receivedAt: string,
  // S3-15a (brainstorm §3.1): the listener that delivered `raw`; the default is the safe one.
  delivery: MessageDelivery = 'history',
): NormalizeResult<InboundMessage> {
  const head = envelope(scope, raw, receivedAt);
  if (typeof head === 'string') return { ok: false, reason: head };
  const { fields, d } = head;
  let isSelf = zcaFlag.parse(head.raw.isSelf);
  if (isSelf === null) {
    const selfUid = toId(scope.selfUid);
    if (!selfUid || !fields.senderUid) return { ok: false, reason: 'missing_self_flag' };
    isSelf = fields.senderUid === selfUid;
  }

  const b = bounded();
  const rawType = typeof d.msgType === 'string' ? d.msgType.trim() : '';
  if (longerThan(rawType, MAX_MSG_TYPE)) b.truncated = true;
  const msgType = cut(rawType, MAX_MSG_TYPE) || UNKNOWN_MSG_TYPE;
  const { text, attachment, supported } = mapContent(msgType, d.content, b);
  const name = typeof d.dName === 'string' ? d.dName : null;
  if (name && longerThan(name, MAX_SENDER_NAME)) b.truncated = true;
  const parsed = inboundMessageSchema.safeParse({
    type: 'message',
    ...fields,
    cliMsgId: toId(d.cliMsgId),
    senderName: name && cut(name, MAX_SENDER_NAME),
    direction: isSelf ? 'outbound' : 'inbound',
    origin: isSelf ? 'other_device' : 'customer',
    externalMessageId: null,
    msgType,
    quoteMsgId: isRecord(d.quote) ? toId(d.quote.globalMsgId) : null,
    text,
    attachment,
    delivery,
    ...(isAutomaticCard(msgType, d.content) ? { automatic: true } : {}),
  });
  return result(parsed, supported, b.truncated);
}

/**
 * Normalizes an `undo`: `content.globalMsgId` is the recalled message's msgId (spike item 10).
 * `isSelf` follows the shared contract: an explicit zca flag wins, else senderUid === selfUid, else
 * null (the core resolves it from the recalled row's direction).
 */
export function normalizeUndo(
  scope: NormalizeScope,
  raw: unknown, // a RawZcaUndo, unchecked
  receivedAt: string,
): NormalizeResult<InboundRecall> {
  const head = envelope(scope, raw, receivedAt);
  if (typeof head === 'string') return { ok: false, reason: head };
  const { fields, d } = head;

  const recalledMsgId = isRecord(d.content) ? toId(d.content.globalMsgId) : null;
  if (!recalledMsgId) return { ok: false, reason: 'missing_recalled_msg_id' };

  const recalledCliMsgId = isRecord(d.content) ? toId(d.content.cliMsgId) : null;
  const parsed = inboundRecallSchema.safeParse({
    type: 'recall',
    ...fields,
    recalledMsgId,
    ...(recalledCliMsgId ? { recalledCliMsgId } : {}),
    isSelf: head.raw.isSelf,
    selfUid: toId(scope.selfUid),
  });
  return result(parsed, true);
}
