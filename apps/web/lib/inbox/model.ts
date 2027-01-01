// S2-17b: pure list logic of the inbox (brainstorm D1, D4, D12). Display only: the API scopes every
// list and counter (CLAUDE.md invariant 2); the tabs here only pick which `queue` to ask for.
import {
  INBOX_CONVERSATION_STATUSES,
  MAX_SEND_IMAGE_BYTES,
  MENTION_MAX,
  RETRYABLE_SEND_ERRORS,
  SEND_IMAGE_MIME_TYPES,
  SEND_MESSAGE_TEXT_MAX,
  UNREAD_COUNT_CAP,
  type ConversationListItem,
  type ConversationStatus,
  type InboxMessage,
  type InternalNote,
  type NotePage,
} from '@spamkt/shared';
import type { Me } from '@/lib/auth/use-me';

/** Names containing digits may be masked phone numbers: never derive initials from them. */
export function conversationAvatarOf(
  row: Pick<ConversationListItem, 'name' | 'threadType'>,
): { kind: 'group' } | { kind: 'person' } | { kind: 'initials'; name: string } {
  if (row.threadType === 'group') return { kind: 'group' };
  if (!row.name?.trim() || /\d/.test(row.name)) return { kind: 'person' };
  return { kind: 'initials', name: row.name };
}

export const CONVERSATION_STATUS_TONE: Record<
  ConversationStatus,
  'brand' | 'success' | 'warning' | 'neutral'
> = { new: 'brand', open: 'success', waiting: 'warning', done: 'neutral' };

export type InboxTabKey = 'all' | 'mine' | 'unassigned';
export interface InboxTab {
  readonly key: InboxTabKey;
  readonly queue?: 'exclude' | 'unassigned';
}
export interface InboxFilters {
  readonly tab: InboxTabKey;
  readonly status?: ConversationStatus;
  readonly account?: string;
  // S3-17c (US-INB-14/15; brainstorm §3.1): sent to the API as they are; it does the filtering.
  readonly unread?: true;
  readonly overdue?: true;
  readonly assignee?: string;
  readonly tag?: string;
  /** Text search over the conversation name and last message (1..100 chars). */
  readonly q?: string;
}
export interface ConversationPage {
  readonly items: ConversationListItem[];
  readonly nextCursor: string | null;
}

type Scope = Me['permissions'][string];
/** Same rule as `can` (lib/auth/use-me), kept here so this module stays free of React. */
const granted = (scope: Scope | undefined): scope is Scope =>
  scope !== undefined && (scope.all || scope.assigned || scope.own || scope.branchIds.length > 0);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** D4: "Tất cả" with a branch-wide view, else "Của tôi"; then "Chưa phân công" when allowed. */
export function inboxTabsOf(me: Pick<Me, 'permissions'>): InboxTab[] {
  const view = me.permissions['chat.view'];
  if (!granted(view)) return [];
  const wide = view.all || view.branchIds.length > 0;
  const tabs: InboxTab[] = wide ? [{ key: 'all' }] : [{ key: 'mine', queue: 'exclude' }];
  if (wide || granted(me.permissions['chat.queue'])) {
    tabs.push({ key: 'unassigned', queue: 'unassigned' });
  }
  return tabs;
}

const isStatus = (value: string | null): value is ConversationStatus =>
  (INBOX_CONVERSATION_STATUSES as readonly (string | null)[]).includes(value);

const uuidParam = (value: string | null): string | undefined =>
  value !== null && UUID.test(value) ? value.toLowerCase() : undefined;

/** `?tab=&status=&account=&unread=1&sla=overdue&assignee=&tag=&q=`; anything not allowed or not valid
 * falls back or is dropped. */
export function parseInboxFilters(
  params: URLSearchParams,
  tabs: readonly InboxTab[],
): InboxFilters {
  const wanted = params.get('tab');
  const tab = tabs.find((t) => t.key === wanted)?.key ?? tabs[0]?.key ?? 'mine';
  const status = params.get('status');
  const account = params.get('account');
  const assignee = uuidParam(params.get('assignee'));
  const tag = uuidParam(params.get('tag'));
  const q = Array.from(params.get('q')?.trim() ?? '')
    .slice(0, 100)
    .join('');
  return {
    tab,
    ...(isStatus(status) ? { status } : {}),
    ...(account !== null && UUID.test(account) ? { account } : {}),
    ...(params.get('unread') === '1' ? { unread: true as const } : {}),
    ...(params.get('sla') === 'overdue' ? { overdue: true as const } : {}),
    ...(assignee ? { assignee } : {}),
    ...(tag ? { tag } : {}),
    ...(q ? { q } : {}),
  };
}

/** The filters as a query string, in a stable order, without the unset ones. */
export function inboxQueryString(filters: InboxFilters): string {
  const params = new URLSearchParams({ tab: filters.tab });
  if (filters.status) params.set('status', filters.status);
  if (filters.account) params.set('account', filters.account);
  if (filters.unread) params.set('unread', '1');
  if (filters.overdue) params.set('sla', 'overdue');
  if (filters.assignee) params.set('assignee', filters.assignee);
  if (filters.tag) params.set('tag', filters.tag);
  if (filters.q) params.set('q', filters.q);
  return params.toString();
}

/** Any filter besides the tab: an empty list then means "nothing matches", not "no conversations". */
export const hasNarrowingFilter = (filters: InboxFilters): boolean =>
  Boolean(
    filters.status ||
    filters.account ||
    filters.unread ||
    filters.overdue ||
    filters.assignee ||
    filters.tag ||
    filters.q,
  );

/** Whole minutes since the wait began (never below 0: a clock a little behind shows 0). */
export const overdueMinutes = (awaitingReplySince: string, now: Date): number =>
  Math.max(0, Math.floor((now.getTime() - Date.parse(awaitingReplySince)) / 60_000));

/** The unread badge: none for 0, "99+" at the API's cap. */
export const unreadLabel = (n: number): string | null =>
  n <= 0 ? null : n >= UNREAD_COUNT_CAP ? '99+' : String(n);

const newestFirst = (a: ConversationListItem, b: ConversationListItem) => {
  if (a.lastMessageAt !== b.lastMessageAt) return a.lastMessageAt < b.lastMessageAt ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
};

/**
 * A freshly read first page merged into the loaded pages (D12): one row per id (the head's
 * version), newest first, the first page longer by the rows that were not loaded, every other
 * page as long as before, each page keeping its cursor.
 */
export function mergeConversationPages(
  pages: readonly ConversationPage[],
  head: ConversationPage,
): ConversationPage[] {
  const byId = new Map<string, ConversationListItem>();
  for (const page of pages) for (const item of page.items) byId.set(item.id, item);
  const loaded = byId.size;
  for (const item of head.items) byId.set(item.id, item);
  const rows = [...byId.values()].sort(newestFirst);
  if (pages.length === 0) return [{ items: rows, nextCursor: head.nextCursor }];
  const added = byId.size - loaded;
  let start = 0;
  return pages.map((page, index) => {
    const size = page.items.length + (index === 0 ? added : 0);
    const items = index === pages.length - 1 ? rows.slice(start) : rows.slice(start, start + size);
    start += size;
    return { items, nextCursor: page.nextCursor };
  });
}

// S2-17c: pure message logic of the conversation pane (brainstorm D9, D12). Display only.
export interface MessagePage {
  readonly items: InboxMessage[];
  readonly nextCursor: string | null;
}
/** A send the web itself is doing (phase d): the POST is running, or it failed before any id. */
export type LocalSendState = 'sending' | 'failed_local';
export type SendState =
  LocalSendState | 'queued' | 'sent' | 'failed_retryable' | 'failed_final' | 'unknown';
export type FailureKey = 'blocked' | 'invalid_recipient' | 'channel_removed' | 'generic';
export type MessageLabel = 'recalled' | 'unsupported' | 'other_device' | 'campaign';

const isRetryable = (code: string | null) =>
  code !== null && (RETRYABLE_SEND_ERRORS as readonly string[]).includes(code);

/** The state under an outbound message (D9); null for inbound and for no send status. */
export function sendStateOf(message: InboxMessage, local?: LocalSendState): SendState | null {
  if (message.direction === 'inbound') return null;
  if (local) return local;
  switch (message.sendStatus) {
    case 'queued':
    case 'sent':
    case 'unknown':
      return message.sendStatus;
    case 'failed':
      return isRetryable(message.sendError) ? 'failed_retryable' : 'failed_final';
    default:
      return null;
  }
}

const FAILURE_KEYS: readonly FailureKey[] = ['blocked', 'invalid_recipient', 'channel_removed'];
/** Which reason sentence a final failure gets; a code never reaches the screen. */
export const failureKey = (code: string | null): FailureKey =>
  FAILURE_KEYS.find((key) => key === code) ?? 'generic';

/** The one label of a message; recalled first (its content is gone, Q-10). */
export function messageLabelOf(message: InboxMessage): MessageLabel | null {
  if (message.recalled) return 'recalled';
  if (message.contentKind === 'unsupported') return 'unsupported';
  if (message.origin === 'other_device' || message.origin === 'campaign') return message.origin;
  return null;
}

/** A temporary message and its server copy share the client's key. */
const keyOf = (m: InboxMessage) => m.externalMessageId ?? m.id;
const newestMessageFirst = (a: InboxMessage, b: InboxMessage) => {
  if (a.sentAt !== b.sentAt) return a.sentAt < b.sentAt ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
};

/**
 * A freshly read first page merged into the loaded pages: one message per key (the head's
 * version), newest first, page sizes as in mergeConversationPages. A head that shares nothing with
 * the first page means messages were missed in between (D12): the head alone replaces everything.
 */
export function mergeMessagePages(pages: readonly MessagePage[], head: MessagePage): MessagePage[] {
  const first = pages[0]?.items ?? [];
  const headKeys = new Set(head.items.map(keyOf));
  if (first.length === 0 || !first.some((m) => headKeys.has(keyOf(m)))) return [head];
  const byKey = new Map<string, InboxMessage>();
  for (const page of pages) for (const m of page.items) byKey.set(keyOf(m), m);
  const loaded = byKey.size;
  for (const m of head.items) byKey.set(keyOf(m), m);
  const rows = [...byKey.values()].sort(newestMessageFirst);
  const added = byKey.size - loaded;
  let start = 0;
  return pages.map((page, index) => {
    const size = page.items.length + (index === 0 ? added : 0);
    const items = index === pages.length - 1 ? rows.slice(start) : rows.slice(start, start + size);
    start += size;
    return { items, nextCursor: page.nextCursor };
  });
}

/** A send of the web itself, kept outside the query cache so that no refetch can wipe it. */
export interface PendingSend {
  /** null: failed for good, `message` already says so. */
  readonly state: LocalSendState | null;
  readonly message: InboxMessage;
}

/**
 * The loaded pages as shown: every send whose key no page holds yet goes into the first page
 * (newest first), with its local state. Once a page holds the key, only the server copy shows.
 */
export function withPendingSends(
  pages: readonly MessagePage[],
  sends: ReadonlyMap<string, PendingSend>,
): { pages: readonly MessagePage[]; local: ReadonlyMap<string, LocalSendState> } {
  const loaded = new Set(pages.flatMap((p) => p.items.map(keyOf)));
  const missing: InboxMessage[] = [];
  const local = new Map<string, LocalSendState>();
  for (const [key, { state, message }] of sends) {
    if (loaded.has(key)) continue;
    missing.push(message);
    if (state) local.set(key, state);
  }
  if (missing.length === 0) return { pages, local };
  const [first, ...rest] = pages;
  const items = [...missing, ...(first?.items ?? [])].sort(newestMessageFirst);
  return { pages: [{ items, nextCursor: first?.nextCursor ?? null }, ...rest], local };
}

// S3-17e; US-INB-11; brainstorm §3.5; invariant 2: messages and internal notes are two newest-first
// streams with their own cursors; the thread shows them by time. Display only: the API scopes both.
export type ThreadItem =
  | { readonly kind: 'message'; readonly message: InboxMessage }
  | { readonly kind: 'note'; readonly note: InternalNote };

const timeOf = (item: ThreadItem) =>
  item.kind === 'message' ? item.message.sentAt : item.note.createdAt;
const idOf = (item: ThreadItem) => (item.kind === 'message' ? item.message.id : item.note.id);
/** Newest first by (time, id); at one instant a message comes before a note. */
const newestItemFirst = (a: ThreadItem, b: ThreadItem) => {
  if (timeOf(a) !== timeOf(b)) return timeOf(a) < timeOf(b) ? 1 : -1;
  if (a.kind !== b.kind) return a.kind === 'message' ? -1 : 1;
  return idOf(a) < idOf(b) ? 1 : idOf(a) > idOf(b) ? -1 : 0;
};

/**
 * The two streams as one, newest first. While older messages remain, a note older than the oldest
 * loaded message stays out (the messages between are not loaded yet). `needOlderNotes`: the note
 * stream has more pages and does not yet reach back past the oldest message shown.
 */
export function threadItemsOf(
  messagePages: readonly MessagePage[],
  notePages: readonly NotePage[],
  hasOlderMessages: boolean,
): { items: ThreadItem[]; needOlderNotes: boolean } {
  const messages = messagePages.flatMap((page) => page.items);
  const notes = notePages.flatMap((page) => page.items);
  const oldest = messages.at(-1)?.sentAt;
  const kept =
    hasOlderMessages && oldest !== undefined ? notes.filter((n) => n.createdAt >= oldest) : notes;
  // An undelivered campaign message is not shown (the API page leaves it out too).
  const shown = messages.filter(
    (m) => !(m.origin === 'campaign' && (m.sendStatus === 'failed' || m.sendStatus === 'unknown')),
  );
  const items: ThreadItem[] = [
    ...shown.map((message) => ({ kind: 'message' as const, message })),
    ...kept.map((note) => ({ kind: 'note' as const, note })),
  ];
  // Without notes the messages are already in the API's order: keep it (same input, same output).
  if (kept.length > 0) items.sort(newestItemFirst);
  const moreNotes = notePages.length > 0 && notePages[notePages.length - 1]?.nextCursor != null;
  const oldestNote = notes.at(-1)?.createdAt;
  const lagging =
    !hasOlderMessages || oldest === undefined || oldestNote === undefined || oldestNote > oldest;
  return { items, needOlderNotes: moreNotes && lagging };
}

// S2-17d: the composer (brainstorm D3, D11). Counted like the API: code points, not UTF-16 units.
/** The "n/4000" counter shows past this many code points. */
export const COUNTER_FROM = 3500;
export const codePoints = (s: string): number => [...s].length;
/** Not blank and at most SEND_MESSAGE_TEXT_MAX code points; the API checks the same again. */
export const canSubmit = (text: string): boolean =>
  text.trim() !== '' && codePoints(text) <= SEND_MESSAGE_TEXT_MAX;

export type ImageInputError = 'tooLarge' | 'unsupported' | 'invalid';
/** Mirrors the API's outbound image rules (25 MiB, jpeg/png/gif/webp, non-empty). */
export const validateImageInput = (file: { readonly size: number; readonly type: string }) =>
  file.size === 0
    ? ('invalid' as const)
    : file.size > MAX_SEND_IMAGE_BYTES
      ? ('tooLarge' as const)
      : !(SEND_IMAGE_MIME_TYPES as readonly string[]).includes(file.type)
        ? ('unsupported' as const)
        : null;

export type ComposerState = 'editable' | 'read_only' | 'removed';
/** From the server's flags only (D3): no `chat.send` here ⇒ read only; account gone ⇒ locked. */
export function composerStateOf(flags: {
  readonly canSend: boolean;
  readonly removed: boolean;
  readonly lockedByConflict: boolean;
}): ComposerState {
  if (!flags.canSend) return 'read_only';
  return flags.removed || flags.lockedByConflict ? 'removed' : 'editable';
}

// S3-17f; US-INB-12; brainstorm §3.6; invariant 2: @mention helpers of the note composer. The ids
// sent come only from people picked from the API's suggestions; the server checks them again.
const MENTION_QUERY_MAX = 40;
/** The text after the nearest `@` before the caret, if that `@` starts the text or follows a space. */
export function activeMentionQuery(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('@');
  if (start < 0) return null;
  if (start > 0 && !/\s/.test(before.charAt(start - 1))) return null;
  const query = before.slice(start + 1);
  if (query.includes('\n') || [...query].length > MENTION_QUERY_MAX) return null;
  return { start, query };
}

/** Replaces `@query` (start..caret) by `@Tên ` and puts the caret after it. */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  name: string,
): { text: string; caret: number } {
  const inserted = `@${name} `;
  return {
    text: text.slice(0, start) + inserted + text.slice(caret),
    caret: start + inserted.length,
  };
}

/**
 * Picked people whose `@Tên` is still in the text, matched on a name boundary (a letter or digit
 * right after it does not count). At each `@` the longest picked name wins, so "@Lan Anh" counts
 * "Lan Anh" and not "Lan". No duplicates, at most MENTION_MAX.
 */
export function mentionIdsIn(
  text: string,
  picked: readonly { userId: string; name: string }[],
): string[] {
  const byLength = [...picked].sort((a, b) => b.name.length - a.name.length);
  const ids = new Set<string>();
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    const rest = text.slice(at + 1);
    const hit = byLength.find(
      (person) =>
        rest.startsWith(person.name) && !/^[\p{L}\p{N}]/u.test(rest.slice(person.name.length)),
    );
    if (hit) ids.add(hit.userId);
  }
  return [...ids].slice(0, MENTION_MAX);
}
