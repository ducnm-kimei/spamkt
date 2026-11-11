// S3-17e; US-INB-11; brainstorm §3.5; invariant 2: the pure interleave of messages and internal
// notes (two newest-first streams, each with its own cursor). Display only: the API scopes both.
import type { InboxMessage, InternalNote, NotePage } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { threadItemsOf, type MessagePage, type ThreadItem } from '../lib/inbox/model';

const uid = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 2, 2, minute)).toISOString();

const message = (n: number, minute = n): InboxMessage => ({
  id: uid(n),
  sentAt: at(minute),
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
});
const note = (n: number, minute = n): InternalNote => ({
  id: uid(n),
  conversationId: uid(900),
  createdAt: at(minute),
  author: { id: uid(1), name: 'Lan' },
  body: `ghi chú ${n}`,
  deleted: false,
  canDelete: false,
  mentions: [],
});
const msgPage = (items: InboxMessage[], nextCursor: string | null = null): MessagePage => ({
  items,
  nextCursor,
});
const notePage = (items: InternalNote[], nextCursor: string | null = null): NotePage => ({
  items,
  nextCursor,
});
/** `m<id>` / `n<id>` per item, newest first, to read an order at a glance. */
const shape = (items: ThreadItem[]) =>
  items.map((i) =>
    i.kind === 'message' ? `m${i.message.id.slice(-2)}` : `n${i.note.id.slice(-2)}`,
  );

describe('threadItemsOf: interleave', () => {
  it('puts a note between two messages by time, newest first, across pages', () => {
    const { items } = threadItemsOf(
      [msgPage([message(50), message(40)], 'c'), msgPage([message(10)])],
      [notePage([note(45), note(20)])],
      false,
    );
    expect(shape(items)).toEqual(['m50', 'n45', 'm40', 'n20', 'm10']);
  });

  it('puts the message first when both share an instant, then the larger id first', () => {
    const { items } = threadItemsOf(
      [msgPage([message(11, 30)])],
      [notePage([note(12, 30), note(13, 30)])],
      false,
    );
    expect(shape(items)).toEqual(['m11', 'n13', 'n12']);
  });

  it('returns exactly the messages when there are no notes', () => {
    const pages = [msgPage([message(3), message(2)], 'c'), msgPage([message(1)])];
    const { items, needOlderNotes } = threadItemsOf(pages, [], true);
    expect(items).toEqual(
      pages.flatMap((p) => p.items).map((m) => ({ kind: 'message', message: m })),
    );
    expect(needOlderNotes).toBe(false);
  });
});

describe('threadItemsOf: notes older than the oldest loaded message', () => {
  it.each([
    { hasOlder: true, kept: ['m50', 'n40', 'm30'], label: 'kept out while older messages remain' },
    {
      hasOlder: false,
      kept: ['m50', 'n40', 'm30', 'n10'],
      label: 'shown once no older message remains',
    },
  ])('$label', ({ hasOlder, kept }) => {
    const { items } = threadItemsOf(
      [msgPage([message(50), message(30)], hasOlder ? 'c' : null)],
      [notePage([note(40), note(10)])],
      hasOlder,
    );
    expect(shape(items)).toEqual(kept);
  });

  it('keeps a note at the exact instant of the oldest loaded message', () => {
    const { items } = threadItemsOf(
      [msgPage([message(50), message(30)], 'c')],
      [notePage([note(31, 30)])],
      true,
    );
    expect(shape(items)).toEqual(['m50', 'm30', 'n31']);
  });
});

describe('threadItemsOf: needOlderNotes', () => {
  // The messages loaded are 50 and 30 (oldest at 30); notes are loaded down to `oldestNote`.
  it.each([
    { more: true, oldestNote: 40, hasOlder: true, expected: true },
    { more: true, oldestNote: 20, hasOlder: true, expected: false },
    { more: false, oldestNote: 40, hasOlder: true, expected: false },
    { more: false, oldestNote: 20, hasOlder: true, expected: false },
    { more: true, oldestNote: 40, hasOlder: false, expected: true },
    { more: true, oldestNote: 20, hasOlder: false, expected: true },
    { more: false, oldestNote: 20, hasOlder: false, expected: false },
  ])(
    'more note pages $more, oldest note at $oldestNote, older messages $hasOlder -> $expected',
    ({ more, oldestNote, hasOlder, expected }) => {
      const { needOlderNotes } = threadItemsOf(
        [msgPage([message(50), message(30)], hasOlder ? 'c' : null)],
        [notePage([note(45), note(oldestNote)], more ? 'n' : null)],
        hasOlder,
      );
      expect(needOlderNotes).toBe(expected);
    },
  );

  it('does not ask before any note page is loaded', () => {
    expect(threadItemsOf([msgPage([message(1)])], [], false).needOlderNotes).toBe(false);
  });
});
