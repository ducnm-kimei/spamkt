// S2-17c: pure message logic of the conversation pane (brainstorm D9, D12): the send state shown
// under a staff message, the reason sentence of a final failure, the label of a message, and the
// merge of a freshly read first page into the loaded pages. Display only: the API decides.
import { RETRYABLE_SEND_ERRORS, type InboxMessage } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  canSubmit,
  codePoints,
  composerStateOf,
  COUNTER_FROM,
  failureKey,
  mergeMessagePages,
  messageLabelOf,
  sendStateOf,
  validateImageInput,
  withPendingSends,
  type MessagePage,
  type PendingSend,
} from '../lib/inbox/model';

const uid = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 2, 2, minute)).toISOString();

const message = (n: number, over: Partial<InboxMessage> = {}): InboxMessage => ({
  id: uid(n),
  sentAt: at(n),
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
  text: `tin ${n}`,
  recalled: false,
  sendStatus: null,
  sendError: null,
  externalMessageId: null,
  sentBy: null,
  senderName: null,
  attachments: [],
  ...over,
});
const outbound = (over: Partial<InboxMessage> = {}) =>
  message(1, {
    direction: 'outbound',
    origin: 'staff',
    sendStatus: 'queued',
    externalMessageId: uid(900),
    sentBy: { id: uid(5), name: 'Lan' },
    ...over,
  });
const ids = (pages: MessagePage[]) => pages.flatMap((p) => p.items.map((m) => m.id));

describe('sendStateOf', () => {
  it('is null for an inbound message, even with a local state', () => {
    expect(sendStateOf(message(1))).toBeNull();
    expect(sendStateOf(message(1), 'sending')).toBeNull();
  });

  it.each([
    ['queued', null, undefined, 'queued'],
    ['queued', null, 'sending', 'sending'],
    ['sent', null, undefined, 'sent'],
    ...RETRYABLE_SEND_ERRORS.map(
      (code) => ['failed', code, undefined, 'failed_retryable'] as const,
    ),
    ['failed', 'blocked', undefined, 'failed_final'],
    ['failed', 'invalid_recipient', undefined, 'failed_final'],
    ['failed', 'channel_removed', undefined, 'failed_final'],
    ['failed', 'zzz_new', undefined, 'failed_final'],
    ['failed', null, undefined, 'failed_final'],
    ['unknown', null, undefined, 'unknown'],
    ['queued', null, 'failed_local', 'failed_local'],
    ['sent', null, 'failed_local', 'failed_local'],
  ] as const)('%s / %s / local %s ⇒ %s', (status, error, local, expected) => {
    expect(sendStateOf(outbound({ sendStatus: status, sendError: error }), local)).toBe(expected);
  });

  it('is null for an outbound message without a send status (typed on the phone)', () => {
    expect(sendStateOf(outbound({ origin: 'other_device', sendStatus: null }))).toBeNull();
  });
});

describe('failureKey', () => {
  it.each([
    ['blocked', 'blocked'],
    ['invalid_recipient', 'invalid_recipient'],
    ['channel_removed', 'channel_removed'],
    ['zzz_new', 'generic'],
    ['temporary', 'generic'],
    [null, 'generic'],
  ] as const)('%s ⇒ %s', (code, expected) => {
    expect(failureKey(code)).toBe(expected);
  });
});

describe('validateImageInput', () => {
  it.each([
    [{ size: 0, type: 'image/png' }, 'invalid'],
    [{ size: 25 * 1024 * 1024 + 1, type: 'image/png' }, 'tooLarge'],
    [{ size: 10, type: 'image/svg+xml' }, 'unsupported'],
    [{ size: 10, type: 'image/gif' }, null],
  ] as const)('validates %j as %s', (file, expected) => {
    expect(validateImageInput(file)).toBe(expected);
  });
});

describe('messageLabelOf', () => {
  it('names a recalled, unsupported, other-device or campaign message', () => {
    expect(messageLabelOf(message(1, { recalled: true, text: null }))).toBe('recalled');
    expect(messageLabelOf(message(1, { contentKind: 'unsupported', text: null }))).toBe(
      'unsupported',
    );
    expect(messageLabelOf(outbound({ origin: 'other_device', sendStatus: null }))).toBe(
      'other_device',
    );
    expect(messageLabelOf(outbound({ origin: 'campaign' }))).toBe('campaign');
    expect(messageLabelOf(message(1))).toBeNull();
    expect(messageLabelOf(outbound())).toBeNull();
  });

  it('puts recalled before every other label', () => {
    expect(messageLabelOf(outbound({ origin: 'other_device', recalled: true }))).toBe('recalled');
    expect(messageLabelOf(message(1, { contentKind: 'unsupported', recalled: true }))).toBe(
      'recalled',
    );
  });
});

describe('mergeMessagePages', () => {
  const older: MessagePage = { items: [message(2), message(1)], nextCursor: 'c-old' };

  it('keeps one message for a temporary one and its server copy, the server copy winning', () => {
    const temporary = outbound({ id: uid(800), sentAt: at(9), text: 'Dạ còn ạ' });
    const loaded: MessagePage[] = [{ items: [temporary, message(3)], nextCursor: 'c-1' }, older];
    const server = outbound({ id: uid(10), sentAt: at(10), text: 'Dạ còn ạ', sendStatus: 'sent' });
    const head: MessagePage = { items: [server, message(3)], nextCursor: 'c-head' };
    const merged = mergeMessagePages(loaded, head);
    expect(ids(merged)).toEqual([uid(10), uid(3), uid(2), uid(1)]);
    expect(merged[0]?.items[0]?.sendStatus).toBe('sent');
    expect(merged.at(-1)?.nextCursor).toBe('c-old');

    const again = mergeMessagePages(merged, head);
    expect(ids(again)).toEqual([uid(10), uid(3), uid(2), uid(1)]);
    expect(again).toHaveLength(2);
  });

  it('adds new messages to the first page and keeps the older pages', () => {
    const loaded: MessagePage[] = [{ items: [message(4), message(3)], nextCursor: 'c-1' }, older];
    const head: MessagePage = { items: [message(6), message(5), message(4)], nextCursor: 'c-h' };
    const merged = mergeMessagePages(loaded, head);
    expect(merged.map((p) => p.items.length)).toEqual([4, 2]);
    expect(ids(merged)).toEqual([uid(6), uid(5), uid(4), uid(3), uid(2), uid(1)]);
    expect(merged.map((p) => p.nextCursor)).toEqual(['c-1', 'c-old']);
  });

  it('replaces everything with the head when it shares nothing with the first page (a gap)', () => {
    const loaded: MessagePage[] = [{ items: [message(4), message(3)], nextCursor: 'c-1' }, older];
    const head: MessagePage = { items: [message(40), message(39)], nextCursor: 'c-gap' };
    expect(mergeMessagePages(loaded, head)).toEqual([head]);
  });

  it('takes the head as the only page when nothing was loaded', () => {
    const head: MessagePage = { items: [message(2)], nextCursor: null };
    expect(mergeMessagePages([], head)).toEqual([head]);
    expect(mergeMessagePages([{ items: [], nextCursor: null }], head)).toEqual([head]);
  });

  it('orders by sentAt desc, then id desc', () => {
    const same = at(30);
    const a = message(50, { sentAt: same });
    const b = message(51, { sentAt: same });
    const loaded: MessagePage[] = [{ items: [a, message(3)], nextCursor: null }];
    const head: MessagePage = { items: [a, b, message(31)], nextCursor: 'c' };
    expect(ids(mergeMessagePages(loaded, head))).toEqual([uid(31), uid(51), uid(50), uid(3)]);
  });
});

// S2-17d: the composer counts like the API (code points, not UTF-16 units) and is shown, locked or
// replaced from the server's flags only.
describe('codePoints', () => {
  it('counts an emoji as one and every combining mark on its own', () => {
    expect('😀'.length).toBe(2);
    expect(codePoints('😀')).toBe(1);
    expect(codePoints('chị ơi 😀')).toBe(8);
    // "ệ" written as e + combining circumflex + combining dot below: three code points.
    expect(codePoints('e\u0302\u0323')).toBe(3);
    expect(codePoints('\u1EC7')).toBe(1);
    expect(codePoints('')).toBe(0);
  });
});

describe('canSubmit', () => {
  it.each([
    ['', false],
    ['   ', false],
    ['\n\t ', false],
    ['a', true],
    [' Dạ còn ạ ', true],
  ] as const)('%j ⇒ %s', (text, expected) => {
    expect(canSubmit(text)).toBe(expected);
  });

  it('takes 4000 code points and refuses 4001, an emoji counting as one', () => {
    expect(canSubmit('a'.repeat(3999) + '😀')).toBe(true);
    expect(canSubmit('a'.repeat(4000) + '😀')).toBe(false);
    expect(canSubmit('😀'.repeat(4000))).toBe(true);
    expect(canSubmit('😀'.repeat(4001))).toBe(false);
  });

  it('shows the counter only past 3500', () => {
    expect(COUNTER_FROM).toBe(3500);
  });
});

describe('composerStateOf', () => {
  it.each([
    [false, false, false, 'read_only'],
    [false, true, false, 'read_only'],
    [false, false, true, 'read_only'],
    [true, false, false, 'editable'],
    [true, true, false, 'removed'],
    [true, false, true, 'removed'],
    [true, true, true, 'removed'],
  ] as const)(
    'canSend %s, removed %s, conflict %s ⇒ %s',
    (canSend, removed, lockedByConflict, expected) => {
      expect(composerStateOf({ canSend, removed, lockedByConflict })).toBe(expected);
    },
  );
});

// S2-17d fix round 1: the web's own sends live outside the query cache, so a refetch that does not
// know them yet cannot wipe them; once the server copy is loaded, it alone is shown.
describe('withPendingSends', () => {
  const temp = (n: number, minute: number) =>
    outbound({ id: uid(n), externalMessageId: uid(n), sentAt: at(minute), text: `tạm ${n}` });
  const sendsOf = (...entries: [number, PendingSend][]) =>
    new Map(entries.map(([n, send]) => [uid(n), send] as const));
  const loaded: MessagePage[] = [
    { items: [message(4), message(3)], nextCursor: 'c-1' },
    { items: [message(2), message(1)], nextCursor: null },
  ];

  it('returns the same pages and no local state without sends', () => {
    const view = withPendingSends(loaded, new Map());
    expect(view.pages).toBe(loaded);
    expect(view.local.size).toBe(0);
  });

  it('puts a send the pages lack into the first page, newest first, with its local state', () => {
    const view = withPendingSends(
      loaded,
      sendsOf([800, { state: 'failed_local', message: temp(800, 5) }]),
    );
    expect(ids([...view.pages])).toEqual([uid(800), uid(4), uid(3), uid(2), uid(1)]);
    expect(view.pages[1]).toBe(loaded[1]);
    expect(view.pages[0]?.nextCursor).toBe('c-1');
    expect(view.local.get(uid(800))).toBe('failed_local');
  });

  it('sorts a send between loaded messages by sentAt', () => {
    const view = withPendingSends(
      loaded,
      sendsOf([800, { state: 'sending', message: temp(800, 3) }]),
    );
    expect(view.pages[0]?.items.map((m) => m.id)).toEqual([uid(4), uid(800), uid(3)]);
  });

  it('shows only the server copy once a page holds the same key, without its local state', () => {
    const server = outbound({ id: uid(10), externalMessageId: uid(800), sendStatus: 'sent' });
    const pages: MessagePage[] = [{ items: [server, message(3)], nextCursor: null }];
    const view = withPendingSends(
      pages,
      sendsOf([800, { state: 'failed_local', message: temp(800, 5) }]),
    );
    expect(view.pages).toBe(pages);
    expect(view.local.has(uid(800))).toBe(false);
  });

  it('shows a final failure (no local state) as the message it holds', () => {
    const failed = { ...temp(800, 5), sendStatus: 'failed' as const };
    const view = withPendingSends(loaded, sendsOf([800, { state: null, message: failed }]));
    expect(view.pages[0]?.items[0]?.sendStatus).toBe('failed');
    expect(view.local.size).toBe(0);
  });

  it('makes a first page when nothing is loaded', () => {
    const view = withPendingSends([], sendsOf([800, { state: 'sending', message: temp(800, 5) }]));
    expect(view.pages).toEqual([{ items: [temp(800, 5)], nextCursor: null }]);
  });
});
