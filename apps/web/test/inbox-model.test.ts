// S2-17b: pure list logic of the inbox (tabs by permission, filters in the query string, the
// unread label, merging a fresh first page into the loaded pages). Display only: the API scopes
// every list.
import { INBOX_CONVERSATION_STATUSES, type ConversationListItem } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  conversationAvatarOf,
  CONVERSATION_STATUS_TONE,
  hasNarrowingFilter,
  inboxQueryString,
  inboxTabsOf,
  mergeConversationPages,
  overdueMinutes,
  parseInboxFilters,
  unreadLabel,
} from '../lib/inbox/model';

const uid = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const none = { all: false, branchIds: [] as string[], assigned: false, own: false };
const ALL = { ...none, all: true };
const BRANCH = { ...none, branchIds: [uid(2)] };
const ASSIGNED = { ...none, assigned: true };

const ALL_TAB = { key: 'all' };
const MINE = { key: 'mine', queue: 'exclude' };
const UNASSIGNED = { key: 'unassigned', queue: 'unassigned' };

describe('inboxTabsOf', () => {
  it.each([
    ['owner', { 'chat.view': ALL, 'chat.queue': ALL }, [ALL_TAB, UNASSIGNED]],
    ['manager', { 'chat.view': BRANCH, 'chat.queue': BRANCH }, [ALL_TAB, UNASSIGNED]],
    ['doctor (chat.view all, no queue)', { 'chat.view': ALL }, [ALL_TAB, UNASSIGNED]],
    ['sale', { 'chat.view': ASSIGNED, 'chat.queue': BRANCH }, [MINE, UNASSIGNED]],
    ['technician', { 'chat.view': ASSIGNED }, [MINE]],
    ['custom role with chat.view assigned only', { 'chat.view': ASSIGNED }, [MINE]],
    ['custom role with chat.view own only', { 'chat.view': { ...none, own: true } }, [MINE]],
    ['no chat.view', { 'chat.queue': BRANCH }, []],
    ['an empty chat.view scope', { 'chat.view': none, 'chat.queue': BRANCH }, []],
  ])('%s', (_who, permissions, tabs) => {
    expect(inboxTabsOf({ permissions })).toEqual(tabs);
  });
});

describe('parseInboxFilters and inboxQueryString', () => {
  const sale = inboxTabsOf({ permissions: { 'chat.view': ASSIGNED, 'chat.queue': BRANCH } });

  it('reads a valid tab, status and account', () => {
    const params = new URLSearchParams(`tab=unassigned&status=waiting&account=${uid(9)}`);
    expect(parseInboxFilters(params, sale)).toEqual({
      tab: 'unassigned',
      status: 'waiting',
      account: uid(9),
    });
  });

  it('falls back to the first tab for a forbidden or unknown tab', () => {
    expect(parseInboxFilters(new URLSearchParams('tab=all'), sale)).toEqual({ tab: 'mine' });
    expect(parseInboxFilters(new URLSearchParams('tab=x'), sale)).toEqual({ tab: 'mine' });
    expect(parseInboxFilters(new URLSearchParams(''), sale)).toEqual({ tab: 'mine' });
  });

  it('drops an unknown status and an account that is not a UUID', () => {
    const params = new URLSearchParams('status=closed&account=12345');
    expect(parseInboxFilters(params, sale)).toEqual({ tab: 'mine' });
  });

  it('writes the filters in a stable order and omits what is not set', () => {
    expect(inboxQueryString({ tab: 'mine' })).toBe('tab=mine');
    expect(inboxQueryString({ account: uid(9), status: 'new', tab: 'unassigned' })).toBe(
      `tab=unassigned&status=new&account=${uid(9)}`,
    );
    const query = inboxQueryString({ tab: 'mine', status: 'done' });
    expect(parseInboxFilters(new URLSearchParams(query), sale)).toEqual({
      tab: 'mine',
      status: 'done',
    });
  });
});

describe('unreadLabel', () => {
  it.each([
    [0, null],
    [1, '1'],
    [99, '99'],
    [100, '99+'],
  ])('%i ⇒ %s', (n, label) => {
    expect(unreadLabel(n)).toBe(label);
  });
});

describe('mergeConversationPages', () => {
  const row = (n: number, at: string, over: Partial<ConversationListItem> = {}) =>
    ({
      id: uid(n),
      branchId: uid(900),
      branchName: 'Cơ sở Q1',
      channelAccountId: uid(901),
      threadType: 'user',
      customerId: null,
      name: `Khách ${n}`,
      avatarName: `Khách ${n}`,
      status: 'open',
      // S3-16d; US-INB-14/15; brainstorm §3.7; invariant 7: neutral SLA fixture.
      awaitingReplySince: null,
      avatarUrl: null,
      slaOverdue: false,
      lastMessageAt: at,
      lastMessagePreview: null,
      lastMessageDirection: 'inbound',
      unreadCount: 0,
      ...over,
    }) satisfies ConversationListItem;
  const t = (minute: number) => `2026-11-06T02:${String(minute).padStart(2, '0')}:00.000Z`;
  const ids = (pages: { items: ConversationListItem[] }[]) =>
    pages.map((p) => p.items.map((i) => i.id));

  // Two loaded pages of two rows; the newest first.
  const loaded = [
    { items: [row(1, t(50)), row(2, t(40))], nextCursor: 'c1' },
    { items: [row(3, t(30)), row(4, t(20))], nextCursor: 'c2' },
  ];

  it('moves an updated row to the top without duplicating it (the head version wins)', () => {
    const head = { items: [row(3, t(55), { unreadCount: 2 }), row(1, t(50))], nextCursor: 'h' };
    const merged = mergeConversationPages(loaded, head);
    expect(ids(merged)).toEqual([
      [uid(3), uid(1)],
      [uid(2), uid(4)],
    ]);
    expect(merged[0]?.items[0]?.unreadCount).toBe(2);
    expect(merged.flatMap((p) => p.items)).toHaveLength(4);
  });

  it('does not lose a row pushed out of the first page by new ones', () => {
    const head = { items: [row(5, t(58)), row(6, t(57))], nextCursor: 'h' };
    const merged = mergeConversationPages(loaded, head);
    // The first page grows by the two new rows; every old row stays.
    expect(ids(merged)).toEqual([
      [uid(5), uid(6), uid(1), uid(2)],
      [uid(3), uid(4)],
    ]);
  });

  it('orders ties on lastMessageAt by id, descending', () => {
    const head = { items: [row(7, t(50))], nextCursor: 'h' };
    const merged = mergeConversationPages(loaded, head);
    expect(merged[0]?.items.map((i) => i.id)).toEqual([uid(7), uid(1), uid(2)]);
  });

  it('keeps the nextCursor of the last page', () => {
    const merged = mergeConversationPages(loaded, { items: [row(5, t(58))], nextCursor: 'h' });
    expect(merged.at(-1)?.nextCursor).toBe('c2');
    expect(merged[0]?.nextCursor).toBe('c1');
  });

  it('starts from the head page when nothing is loaded', () => {
    const head = { items: [row(1, t(50))], nextCursor: 'h' };
    expect(mergeConversationPages([], head)).toEqual([head]);
  });
});

describe('conversationAvatarOf', () => {
  it.each([
    ['group', 'Chị Thu Hà', { kind: 'group' }],
    ['user', null, { kind: 'person' }],
    ['user', '', { kind: 'person' }],
    ['user', '0912 xxx 678', { kind: 'person' }],
    ['user', 'xxxx xxx 123', { kind: 'person' }],
    ['user', 'Chị Thu Hà', { kind: 'initials', name: 'Chị Thu Hà' }],
  ] as const)('uses a safe avatar for %s / %s', (threadType, name, expected) => {
    expect(conversationAvatarOf({ threadType, name })).toEqual(expected);
  });
});

it('assigns a badge tone to every conversation status', () => {
  expect(Object.keys(CONVERSATION_STATUS_TONE).sort()).toEqual(
    [...INBOX_CONVERSATION_STATUSES].sort(),
  );
  expect(CONVERSATION_STATUS_TONE).toEqual({
    new: 'brand',
    open: 'success',
    waiting: 'warning',
    done: 'neutral',
  });
});

// S3-17c; US-INB-14/15; brainstorm §3.1: the unread / overdue / assignee / tag filters in the URL.
describe('S3-17c inbox filters in the query string', () => {
  const tabs = inboxTabsOf({ permissions: { 'chat.view': ALL, 'chat.queue': ALL } });
  const parse = (query: string) => parseInboxFilters(new URLSearchParams(query), tabs);
  const UPPER = uid(7).toUpperCase();

  it.each([
    ['unread=1', { tab: 'all', unread: true }],
    ['unread=true', { tab: 'all' }],
    ['unread=0', { tab: 'all' }],
    ['sla=overdue', { tab: 'all', overdue: true }],
    ['sla=x', { tab: 'all' }],
    [`assignee=${uid(7)}`, { tab: 'all', assignee: uid(7) }],
    [`assignee=${UPPER}`, { tab: 'all', assignee: uid(7) }],
    ['assignee=me', { tab: 'all' }],
    [`tag=${UPPER}`, { tab: 'all', tag: uid(7) }],
    ['tag=12345', { tab: 'all' }],
    ['q=Lan', { tab: 'all', q: 'Lan' }],
    ['q=%20%20', { tab: 'all' }],
    [`q=${'😀'.repeat(101)}`, { tab: 'all', q: '😀'.repeat(100) }],
  ])('parse %s', (query, expected) => {
    expect(parse(query)).toEqual(expected);
  });

  it('writes tab,status,account,unread,sla,assignee,tag in that order and round-trips', () => {
    const filters = {
      tab: 'all',
      status: 'open',
      account: uid(9),
      unread: true,
      overdue: true,
      assignee: uid(7),
      tag: uid(8),
      q: 'Lan',
    } as const;
    const query = inboxQueryString(filters);
    expect(query).toBe(
      `tab=all&status=open&account=${uid(9)}&unread=1&sla=overdue&assignee=${uid(7)}&tag=${uid(8)}&q=Lan`,
    );
    expect(parse(query)).toEqual(filters);
    expect(inboxQueryString(parse(query))).toBe(query);
  });

  it.each([
    [{ tab: 'all' }, false],
    [{ tab: 'mine' }, false],
    [{ tab: 'all', status: 'new' }, true],
    [{ tab: 'all', account: uid(9) }, true],
    [{ tab: 'all', unread: true }, true],
    [{ tab: 'all', overdue: true }, true],
    [{ tab: 'all', assignee: uid(7) }, true],
    [{ tab: 'all', tag: uid(8) }, true],
    [{ tab: 'all', q: 'Lan' }, true],
  ] as const)('hasNarrowingFilter %j -> %s', (filters, expected) => {
    expect(hasNarrowingFilter(filters)).toBe(expected);
  });

  it.each([
    ['at once', '2026-11-06T02:00:00.000Z', '2026-11-06T02:00:00.000Z', 0],
    ['22 minutes', '2026-11-06T02:00:00.000Z', '2026-11-06T02:22:00.000Z', 22],
    ['59 s past 22 minutes', '2026-11-06T02:00:00.000Z', '2026-11-06T02:22:59.000Z', 22],
    ['a clock a little behind', '2026-11-06T02:00:05.000Z', '2026-11-06T02:00:00.000Z', 0],
  ])('overdueMinutes: %s', (_name, since, now, expected) => {
    expect(overdueMinutes(since, new Date(now))).toBe(expected);
  });
});
