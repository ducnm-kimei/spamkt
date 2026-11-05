// S2-13a: pure tests of the inbox cursor codec and the shared enum tuples (no database).
import {
  INBOX_ATTACHMENT_KINDS,
  INBOX_ATTACHMENT_STATUSES,
  INBOX_CONTENT_KINDS,
  INBOX_CONVERSATION_STATUSES,
  INBOX_SEND_STATUSES,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_KINDS,
  ATTACHMENT_STATUSES,
  CONVERSATION_STATUSES,
  MESSAGE_CONTENT_KINDS,
  MESSAGE_SEND_STATUSES,
} from '../../src/db/schema/index.js';
import { decodeInboxCursor, encodeInboxCursor } from '../../src/modules/chat/inbox-cursor.js';

const id = '01900000-0000-7000-8000-00000000abcd';
const at = '2026-11-05T01:02:03.000001Z';
const raw = (text: string) => Buffer.from(text).toString('base64url');

describe('inbox cursor', () => {
  it('round-trips the microsecond instant and the id', () => {
    expect(decodeInboxCursor(encodeInboxCursor(at, id))).toEqual({ at, id });
  });

  it('lower-cases the id', () => {
    expect(decodeInboxCursor(raw(`${at}|${id.toUpperCase()}`))).toEqual({ at, id });
  });

  it.each([
    ['empty', ''],
    ['garbage', '!!not-base64!!'],
    ['base64 garbage', raw('hello')],
    ['wrong separator', raw(`${at},${id}`)],
    ['3-digit fraction', raw(`2026-11-05T01:02:03.000Z|${id}`)],
    ['not a calendar day', raw(`2026-02-31T01:02:03.000001Z|${id}`)],
    ['year before 2000', raw(`1999-11-05T01:02:03.000001Z|${id}`)],
    ['non-UUID id', raw(`${at}|0190000000007000800000000000abcd----`)],
    ['trailing data', raw(`${at}|${id}|x`)],
  ])('rejects %s', (_name, cursor) => {
    expect(decodeInboxCursor(cursor)).toBeUndefined();
  });
});

describe('shared inbox tuples match the database schema', () => {
  it.each([
    [INBOX_CONVERSATION_STATUSES, CONVERSATION_STATUSES],
    [INBOX_CONTENT_KINDS, MESSAGE_CONTENT_KINDS],
    [INBOX_SEND_STATUSES, MESSAGE_SEND_STATUSES],
    [INBOX_ATTACHMENT_STATUSES, ATTACHMENT_STATUSES],
    [INBOX_ATTACHMENT_KINDS, ATTACHMENT_KINDS],
  ])('%j', (shared, db) => {
    expect([...shared]).toEqual([...db]);
  });
});
