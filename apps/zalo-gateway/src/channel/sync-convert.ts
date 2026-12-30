// Phone sync (zca `syncMessages`) -> the listener's message shape, so the same durable ingress and
// normalizer take it. Pure and bounded; no logging, no content ever leaves. A message whose content
// is not plain text is counted and skipped, except the account's own photos; stickers, files and
// other kinds wait.

import { allowedMediaUrl } from '@spamkt/shared';
import { z } from 'zod';

/** Every key of `SyncConversion.skips`: no digits, the logger drops a code with more than four. */
export const SKIP_KEY = /^[A-Z_]{1,35}$/;

/** Which conversations one request covered; partition ids are Zalo's noised ids, never logged. */
export const syncPartitionSchema = z.string().min(1).max(128);
export const syncBatchSchema = z.object({
  partitions: z.array(syncPartitionSchema).max(100),
  done: z.int().nonnegative(),
  total: z.int().nonnegative(),
});

const MAX_CONVERSATIONS = 5_000;
const MAX_MESSAGES = 200_000;
const ID = /^[0-9A-Za-z_-]{1,64}$/;

export interface SyncConversion {
  /** Listener-shaped messages, split by thread (the ingress takes one thread type per batch). */
  user: unknown[];
  group: unknown[];
  conversations: number;
  messages: number;
  skipped: number;
  errors: number;
  /** Histogram of `msgType` (numeric in the sync protocol) across every message, for diagnosis. */
  types: Record<string, number>;
  /** Why messages were skipped: sender, kind and every failed check (`SELF_TEXT_ID`): count. */
  skips: Record<string, number>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

const letter = (digit: string) => 'ABCDEFGHIJ'.charAt(Number(digit));
/** `SyncMessageStatus`: 0 unspecified, 1 failed, 2 sending, 3 sent, 4 received, 5 seen. */
const statusKey = (m: Record<string, unknown>) =>
  `ST${Number.isInteger(m.status) && Number(m.status) >= 0 && Number(m.status) <= 9 ? letter(String(m.status)) : 'X'}`;
/** A photo, file or link sits in an entry, not always with an address. */
const hasEntry = (m: Record<string, unknown>) =>
  isObject(m.meta) && Array.isArray(m.meta.attachs) && m.meta.attachs.length > 0;
/** Sync `msgType` of a sticker: its content is a code (`[^id,category^]`), not a text. */
const STICKER = 10;
/** Sync `msgType` of a photo: the picture sits in `meta.attachs[0]`, not in the content. */
const PHOTO = 4;
/** Formats the chat can show; a phone may offer JXL, which browsers cannot. */
const SHOWABLE = /\.(jpe?g|png|webp)$/i;
const CLIENT_ID = /^[1-9][0-9]{0,29}$/;
const delivered = (m: Record<string, unknown>) =>
  m.status === 3 || m.status === 4 || m.status === 5;

const EXTENSIONS = new Set(
  'JPG JPEG PNG WEBP GIF JXL HEIC MP4 MOV AAC M4A AMR MP3 PDF DOC DOCX XLS XLSX PPT PPTX ZIP RAR TXT'.split(
    ' ',
  ),
);

const extensionOf = (v: unknown) => {
  const url = URL.parse(str(v) ?? '');
  if (!url) return 'NONE';
  const ext = /\.([0-9a-z]{1,8})$/i.exec(url.pathname)?.[1]?.toUpperCase();
  return ext !== undefined && EXTENSIONS.has(ext) && /^[A-Z]+$/.test(ext) ? ext : 'OTHER';
};

/** The links of a photo entry, best picture first: the `hd` and `rawUrl` of its params, the link
 * itself, then the thumbnail. */
function photoLinks(a: Record<string, unknown>) {
  let params: unknown;
  try {
    params = JSON.parse(str(a.params) ?? '');
  } catch {
    params = undefined;
  }
  const p = isObject(params) ? params : {};
  return { hd: p.hd, href: a.href, raw: p.rawUrl, thumb: a.thumb };
}
const showable = (v: unknown): string | null => {
  // Only a host the media job downloads from: anything else would be stored as a failed picture.
  const url = URL.parse(allowedMediaUrl(str(v) ?? '') ?? '');
  return url?.protocol === 'https:' && !url.username && !url.password && SHOWABLE.test(url.pathname)
    ? url.href
    : null;
};

/** The listener's `chat.photo` content of an own photo, or why none of its links can be shown. */
function ownPhoto(
  m: Record<string, unknown>,
): { content: Record<string, unknown> } | { skip: string } | null {
  const a: unknown =
    isObject(m.meta) && Array.isArray(m.meta.attachs) ? m.meta.attachs[0] : undefined;
  if (m.msgType !== PHOTO || !isObject(a)) return null;
  const links = photoLinks(a);
  const href =
    showable(links.hd) ?? showable(links.href) ?? showable(links.raw) ?? showable(links.thumb);
  if (href === null) {
    const { hd, href: main, thumb } = links;
    return { skip: `PHOTO_H_${extensionOf(hd)}_L_${extensionOf(main)}_T_${extensionOf(thumb)}` };
  }
  const content = str(m.content);
  return {
    content: {
      href,
      thumb: showable(links.thumb) ?? href,
      title: str(a.title) ?? (content !== null && !content.startsWith('{') ? content : ''),
      description: str(a.description) ?? '',
      params: str(a.params) ?? '',
    },
  };
}

/**
 * A skipped non-text message as `M<type>_N<attachments>_<flags>_<extension>_A<attachment type>_ST<status>`
 * with every digit as a letter (0 = A … 9 = J), so the
 * sync types can be mapped to the listener's. Flags: own (O), no global id (Z), https link (H), other
 * link (U), https thumb (T), title (I), params (P), description (D), sticker ids (C), extra info (E).
 * Only presence and values of closed lists are kept, never content.
 */
function attachmentKey(m: Record<string, unknown>, selfUid: string): string | null {
  const attachs = isObject(m.meta) ? m.meta.attachs : null;
  if (typeof m.msgType !== 'number' || m.msgType <= 0 || !Array.isArray(attachs)) return null;
  const a: unknown = attachs[0];
  if (!isObject(a)) return null;
  const href = URL.parse(str(a.href) ?? '');
  const flags = [
    ['O', m.uidFrom === selfUid],
    ['Z', !/^[1-9][0-9]{0,29}$/.test(String(m.msgId))],
    ['H', href?.protocol === 'https:'],
    ['U', str(a.href) !== null && href?.protocol !== 'https:'],
    ['T', (str(a.thumb) ?? '').startsWith('https://')],
    ['I', str(a.title) !== null],
    ['P', str(a.params) !== null],
    ['D', str(a.description) !== null],
    ['C', Number(a.catId) > 0 && Number(a.id) > 0],
    ['E', str(a.extInfo) !== null],
  ];
  const extension = (v: string) => /\.([0-9a-z]{1,8})$/i.exec(v)?.[1]?.toUpperCase();
  const ext = extension(href?.pathname ?? '') ?? extension(str(a.title) ?? '');
  const kind = str(a.type);
  return [
    `M${Math.min(Math.trunc(m.msgType), 9_999)}`,
    `N${Math.min(attachs.length, 9)}`,
    flags.map(([flag, on]) => (on ? flag : '')).join(''),
    ext === undefined ? 'NONE' : EXTENSIONS.has(ext) ? ext : 'OTHER',
    kind === null ? 'A' : /^[0-9]{1,4}$/.test(kind) ? `A${kind}` : 'AX',
    statusKey(m),
  ]
    .join('_')
    .replace(/[0-9]/g, letter);
}

/**
 * The failed checks of a skipped message as a stable key; the content is only looked at, never kept.
 * Thread, sender, time, global id, empty, JSON, JSON with a `title`. `SKIP_` + the longest key must fit
 * the logger's 40-character codes, or the reason is dropped from the line.
 */
function skipKey(m: Record<string, unknown>, threadId: string | null, selfUid: string): string {
  const shape = attachmentKey(m, selfUid);
  if (shape) return shape;
  const id = (v: string | null) => v !== null && ID.test(v);
  const uidFrom = str(m.uidFrom);
  const content = str(m.content);
  const why: string[] = [];
  if (!id(threadId)) why.push('THR');
  if (!id(uidFrom)) why.push('SND');
  if (typeof m.ts !== 'number' || !Number.isFinite(m.ts)) why.push('TIME');
  if (!/^[1-9][0-9]{0,29}$/.test(String(m.msgId))) why.push('ID');
  // An own text without a global id counts only once it left the phone.
  if (why.at(-1) === 'ID' && uidFrom === selfUid) {
    if (!CLIENT_ID.test(str(m.cliMsgId) ?? '')) why.push('CLI');
    if (!delivered(m)) why.push(statusKey(m));
  }
  if (m.msgType === STICKER) why.push('STK');
  if (content === null) why.push('EMPTY');
  else if (content.startsWith('{')) {
    let title: unknown;
    try {
      title = (JSON.parse(content) as { title?: unknown }).title;
    } catch {
      title = undefined;
    }
    why.push(str(title) === null ? 'JSON' : 'TITLE');
  }
  const who = !id(uidFrom) ? 'ANON' : uidFrom === selfUid ? 'SELF' : 'PEER';
  // msgType 0 is a text message in the sync protocol.
  return [who, m.msgType === 0 ? 'TEXT' : 'OTHER', ...why].join('_').slice(0, 35);
}

export function convertSync(raw: unknown, selfUid: string): SyncConversion {
  const out: SyncConversion = {
    user: [],
    group: [],
    conversations: 0,
    messages: 0,
    skipped: 0,
    errors: 0,
    types: {},
    skips: {},
  };
  if (!isObject(raw)) return out;
  out.errors = Array.isArray(raw.errors) ? raw.errors.length : 0;
  const conversations = Array.isArray(raw.conversations) ? raw.conversations : [];
  for (const conv of conversations.slice(0, MAX_CONVERSATIONS)) {
    if (!isObject(conv)) continue;
    out.conversations++;
    const threadId = str(conv.threadId);
    const isGroup = conv.type === 1;
    const messages = Array.isArray(conv.messages) ? conv.messages : [];
    for (const m of messages) {
      if (out.messages >= MAX_MESSAGES) return out;
      if (!isObject(m)) continue;
      out.messages++;
      const type = String(typeof m.msgType === 'number' ? m.msgType : 'x').slice(0, 32);
      out.types[type] = (out.types[type] ?? 0) + 1;
      const content = typeof m.content === 'string' ? m.content : null;
      const uidFrom = str(m.uidFrom);
      // The phone's global id is the listener's `msgId` (same id space, verified on a live account:
      // 153 of 160 synced ids were already stored with the same timestamp). `"0"` = the phone has none;
      // the text was typed on
      // that very phone and is identified by its client id, which the listener's copy also has (equal
      // in 3,146 of 3,146 messages seen both ways). Anyone else's message without one is skipped.
      const msgId =
        /^[0-9]{1,30}$/.test(String(m.msgId)) && m.msgId !== '0' ? String(m.msgId) : null;
      const cliMsgId = str(m.cliMsgId);
      const isSelf = uidFrom === selfUid;
      const photo = isSelf && delivered(m) ? ownPhoto(m) : null;
      const picture = photo && 'content' in photo ? photo.content : null;
      const clientOnly =
        msgId === null &&
        isSelf &&
        // 0 is a text whatever comes with it; another type only with nothing that would be lost,
        // or a photo, which keeps its picture.
        (picture !== null || m.msgType === 0 || !hasEntry(m)) &&
        delivered(m) &&
        cliMsgId !== null &&
        CLIENT_ID.test(cliMsgId);
      const ts = typeof m.ts === 'number' && Number.isFinite(m.ts) ? m.ts : null;
      const plain = content !== null && content !== '' && !content.startsWith('{');
      if (
        !threadId ||
        !ID.test(threadId) ||
        !uidFrom ||
        !ID.test(uidFrom) ||
        ts === null ||
        // An own photo without its picture never becomes a text: its caption would take the id and
        // the listener's copy of the picture would be dropped.
        (picture === null &&
          (!plain || m.msgType === STICKER || (isSelf && m.msgType === PHOTO))) ||
        (msgId === null && !clientOnly)
      ) {
        out.skipped++;
        const key = photo && 'skip' in photo ? photo.skip : skipKey(m, threadId, selfUid);
        out.skips[key] = (out.skips[key] ?? 0) + 1;
        continue;
      }
      // One message holds one picture; more would show up here.
      if (picture && (m.meta as { attachs: unknown[] }).attachs.length > 1)
        out.skips.PHOTO_EXTRA = (out.skips.PHOTO_EXTRA ?? 0) + 1;
      (isGroup ? out.group : out.user).push({
        type: isGroup ? 1 : 0,
        threadId,
        isSelf,
        data: {
          ...(msgId === null ? { clientOnly: true } : { msgId }),
          cliMsgId: cliMsgId ?? '0',
          uidFrom,
          idTo: isGroup ? threadId : isSelf ? threadId : selfUid,
          ts: String(ts),
          msgType: picture ? 'chat.photo' : 'webchat',
          content: picture ?? content,
        },
      });
    }
  }
  return out;
}
