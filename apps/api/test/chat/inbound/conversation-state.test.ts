import { describe, expect, it } from 'vitest';
import {
  contentKindOf,
  messageSentAt,
  messageTime,
  previewOf,
  nextConversation,
  type ConversationState,
} from '../../../src/modules/chat/inbound/conversation-state.js';

const old = '2026-11-01T00:00:00.000Z';
const now = '2026-11-01T00:05:00.000Z';
const later = '2026-11-01T00:10:00.000Z';
const state = (overrides: Partial<ConversationState> = {}): ConversationState => ({
  status: 'open',
  statusAt: old,
  lastMessageAt: old,
  lastMessageId: 'b',
  lastMessagePreview: 'old',
  lastMessageDirection: 'inbound',
  lastInboundAt: old,
  ...overrides,
});
const message = {
  id: 'c',
  sentAt: now,
  origin: 'customer' as const,
  direction: 'inbound' as const,
  preview: 'new',
};
describe('conversation state', () => {
  it.each([
    ['webchat', 'text'],
    ['chat.sticker', 'sticker'],
    ['chat.photo', 'photo'],
    ['chat.video.msg', 'video'],
    ['share.file', 'file'],
    ['chat.voice', 'voice'],
    ['unknown', 'unsupported'],
  ])('maps %s to %s', (input, output) => expect(contentKindOf(input)).toBe(output));
  it.each([
    [null, now],
    ['2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z'],
    ['2026-09-30T23:59:59.999Z', now],
    ['2026-11-01T00:15:00.000Z', '2026-11-01T00:15:00.000Z'],
    ['2026-11-01T00:15:00.001Z', now],
    [old, old],
  ])('clamps %s at a UTC month boundary', (ts, expected) =>
    expect(messageSentAt(ts, now)).toBe(expected),
  );
  it.each([
    [null, now, false],
    [now, now, false],
    ['2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', false],
    ['2026-09-30T23:59:59.999Z', now, true],
    ['2026-11-01T00:15:00.000Z', '2026-11-01T00:15:00.000Z', false],
    ['2026-11-01T00:15:00.001Z', now, true],
  ] as const)('detects out-of-window provider time %s', (ts, sentAt, outOfWindow) => {
    expect(messageTime(ts, now)).toEqual({ sentAt, outOfWindow });
  });
  it.each([null, '', ' \n\t'])('drops blank preview %s', (text) =>
    expect(previewOf(text)).toBeNull(),
  );
  it.each([100, 101])('cuts %i emoji by code points', (length) => {
    expect(previewOf('😀'.repeat(length))).toBe('😀'.repeat(100));
    expect(previewOf('x'.repeat(length))).toBe('x'.repeat(100));
  });
  it.each(['inbound', 'outbound'] as const)('creates %s conversations', (direction) => {
    expect(
      nextConversation(null, {
        ...message,
        direction,
        origin: direction === 'inbound' ? 'customer' : 'other_device',
      }),
    ).toEqual({
      status: direction === 'inbound' ? 'new' : 'waiting',
      statusAt: now,
      lastMessageAt: now,
      lastMessageId: 'c',
      lastMessagePreview: 'new',
      lastMessageDirection: direction,
      lastInboundAt: direction === 'inbound' ? now : null,
    });
  });
  it.each([
    ['done', 'customer', 'new'],
    ['waiting', 'customer', 'open'],
    ['new', 'customer', 'new'],
    ['open', 'customer', 'open'],
    ['open', 'staff', 'waiting'],
    ['done', 'other_device', 'waiting'],
    ['open', 'other_device', 'waiting'],
    ['new', 'other_device', 'waiting'],
    ['waiting', 'other_device', 'waiting'],
    ['done', 'campaign', 'done'],
  ] as const)('%s + %s -> %s', (status, origin, expected) => {
    const result = nextConversation(state({ status }), {
      ...message,
      origin,
      direction: origin === 'customer' ? 'inbound' : 'outbound',
    });
    expect(result).toMatchObject({
      status: expected,
      statusAt: expected === status ? old : now,
      lastMessageId: 'c',
    });
  });
  it('keeps status for a delayed message while advancing the last message and inbound time', () => {
    expect(nextConversation(state({ status: 'done', statusAt: later }), message)).toMatchObject({
      status: 'done',
      statusAt: later,
      lastMessageAt: now,
      lastInboundAt: now,
    });
  });
  it.each([old, now] as const)(
    'keeps status for other_device at or before statusAt (%s)',
    (sentAt) => {
      expect(
        nextConversation(
          state({ status: 'done', statusAt: now, lastMessageAt: '2026-10-31T23:00:00.000Z' }),
          {
            ...message,
            sentAt,
            origin: 'other_device',
            direction: 'outbound',
          },
        ),
      ).toMatchObject({
        status: 'done',
        statusAt: now,
        lastMessageAt: sentAt,
        lastMessageDirection: 'outbound',
        lastInboundAt: old,
      });
    },
  );
  it('advances inbound independently of last message and retains newer status', () => {
    expect(
      nextConversation(state({ statusAt: later, lastMessageAt: later }), message),
    ).toMatchObject({ lastMessageAt: later, lastMessageId: 'b', lastInboundAt: now });
  });
  it.each([
    ['a', false],
    ['b', false],
    ['c', true],
  ] as const)('breaks equal-time ties with id %s', (id, changes) => {
    const result = nextConversation(state(), { ...message, id, sentAt: old });
    if (changes) expect(result).toMatchObject({ lastMessageId: id, statusAt: old });
    else expect(result).toBeNull();
  });
  it('does nothing for a fully older message', () =>
    expect(
      nextConversation(state(), { ...message, sentAt: '2026-10-31T23:59:00.000Z' }),
    ).toBeNull());

  // S34-01a: a thread opened by staff before any message (last_message_at = the open time). A
  // customer message backfilled from before the opening is still its first message.
  const empty = (overrides: Partial<ConversationState> = {}) =>
    state({
      status: 'waiting',
      statusAt: now,
      lastMessageAt: now,
      lastMessageId: null,
      lastMessagePreview: null,
      lastMessageDirection: null,
      lastInboundAt: null,
      ...overrides,
    });
  it.each([old, now, later])(
    'an empty waiting thread takes a customer message sent at %s',
    (sentAt) =>
      expect(nextConversation(empty(), { ...message, sentAt })).toEqual({
        status: 'open',
        statusAt: sentAt,
        lastMessageAt: sentAt,
        lastMessageId: 'c',
        lastMessagePreview: 'new',
        lastMessageDirection: 'inbound',
        lastInboundAt: sentAt,
      }),
  );
  it.each(['staff', 'other_device', 'campaign'] as const)(
    'an empty waiting thread takes an older %s message and keeps waiting',
    (origin) =>
      expect(
        nextConversation(empty(), { ...message, sentAt: old, origin, direction: 'outbound' }),
      ).toEqual({
        status: 'waiting',
        statusAt: old,
        lastMessageAt: old,
        lastMessageId: 'c',
        lastMessagePreview: 'new',
        lastMessageDirection: 'outbound',
        lastInboundAt: null,
      }),
  );
  // Both messages are older than the opening (backfill): the status follows the later one, in
  // whichever order they arrive.
  const first = '2026-10-31T09:00:00.000Z';
  const second = '2026-10-31T09:30:00.000Z';
  it.each([
    ['customer then phone', 'customer', 'other_device', 'waiting', false],
    ['phone then customer', 'other_device', 'customer', 'open', false],
    ['customer then phone, newest first', 'customer', 'other_device', 'waiting', true],
    ['phone then customer, newest first', 'other_device', 'customer', 'open', true],
  ] as const)(
    'an empty waiting thread takes two backfilled messages: %s',
    (_name, firstOrigin, secondOrigin, status, newestFirst) => {
      const of = (id: string, sentAt: string, origin: 'customer' | 'other_device') => ({
        ...message,
        id,
        sentAt,
        origin,
        direction: origin === 'customer' ? ('inbound' as const) : ('outbound' as const),
      });
      const sent = [of('c', first, firstOrigin), of('d', second, secondOrigin)];
      const result = (newestFirst ? sent.reverse() : sent).reduce<ConversationState>(
        (current, msg) => nextConversation(current, msg) ?? current,
        empty(),
      );
      expect(result).toMatchObject({
        status,
        statusAt: second,
        lastMessageAt: second,
        lastMessageId: 'd',
        lastInboundAt: firstOrigin === 'customer' ? first : second,
      });
    },
  );
  it.each([
    [old, 'done', now],
    [later, 'new', later],
  ] as const)(
    'an empty done thread takes a message sent at %s and is %s',
    (sentAt, status, statusAt) =>
      expect(nextConversation(empty({ status: 'done' }), { ...message, sentAt })).toMatchObject({
        status,
        statusAt,
        lastMessageAt: sentAt,
        lastMessageId: 'c',
      }),
  );
  it('a waiting thread with messages keeps its time rule', () =>
    expect(
      nextConversation(empty({ lastMessageId: 'b' }), { ...message, sentAt: old }),
    ).toMatchObject({
      status: 'waiting',
      statusAt: now,
      lastMessageAt: now,
      lastMessageId: 'b',
      lastInboundAt: old,
    }));
});
