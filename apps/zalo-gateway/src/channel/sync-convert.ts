// Phone sync (zca `syncMessages`) -> the listener's message shape, so the same durable ingress and
// normalizer take it. Pure and bounded; no logging, no content ever leaves. A message whose content
// is not plain text (stickers, photos, files carry a JSON string) is counted and skipped for now.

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
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function convertSync(raw: unknown, selfUid: string): SyncConversion {
  const out: SyncConversion = {
    user: [],
    group: [],
    conversations: 0,
    messages: 0,
    skipped: 0,
    errors: 0,
    types: {},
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
      const msgId = str(m.msgId) !== '0' ? str(m.msgId) : null;
      const cliMsgId = str(m.cliMsgId);
      const ts = typeof m.ts === 'number' && Number.isFinite(m.ts) ? m.ts : null;
      const plain = content !== null && content !== '' && !content.startsWith('{');
      if (
        !threadId ||
        !ID.test(threadId) ||
        !uidFrom ||
        !ID.test(uidFrom) ||
        ts === null ||
        !plain ||
        !(msgId ?? cliMsgId)
      ) {
        out.skipped++;
        continue;
      }
      const isSelf = uidFrom === selfUid;
      (isGroup ? out.group : out.user).push({
        type: isGroup ? 1 : 0,
        threadId,
        isSelf,
        data: {
          msgId: msgId ?? `c${cliMsgId}`,
          cliMsgId: cliMsgId ?? '0',
          uidFrom,
          idTo: isGroup ? threadId : isSelf ? threadId : selfUid,
          ts: String(ts),
          msgType: 'webchat',
          content,
        },
      });
    }
  }
  return out;
}
