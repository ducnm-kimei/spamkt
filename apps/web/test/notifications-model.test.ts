// S3-17d: the pure part of the notification bell (brainstorm §3.8; invariant 2: the link is the
// API's to allow, a lost conversation gives none).
import { describe, expect, it } from 'vitest';
import { notificationHref } from '../lib/notifications/queries';

const ID = '0190b2c0-0000-7000-8000-000000000001';
const NOTE = '0190b2c0-0000-7000-8000-000000000002';
const item = (
  kind: 'mention' | 'assigned' | 'queue' | 'sla',
  conversation: { id: string; name: string | null } | null,
  noteId: string | null,
) => ({
  id: '0190b2c0-0000-7000-8000-000000000003',
  kind,
  createdAt: '2026-11-12T01:00:00.000Z',
  readAt: null,
  conversation,
  noteId,
});

describe('notificationHref', () => {
  it.each([
    [
      'mention with a note',
      item('mention', { id: ID, name: 'A' }, NOTE),
      `/hop-chat/${ID}?note=${NOTE}`,
    ],
    ['mention without a note', item('mention', { id: ID, name: 'A' }, null), `/hop-chat/${ID}`],
    ['assigned', item('assigned', { id: ID, name: 'A' }, null), `/hop-chat/${ID}`],
    ['queue', item('queue', { id: ID, name: null }, null), `/hop-chat/${ID}`],
    ['sla', item('sla', { id: ID, name: 'A' }, null), `/hop-chat/${ID}`],
    [
      'assigned, other kinds ignore a note',
      item('assigned', { id: ID, name: 'A' }, NOTE),
      `/hop-chat/${ID}`,
    ],
    ['mention, conversation gone', item('mention', null, null), null],
    ['sla, conversation gone', item('sla', null, null), null],
  ])('%s', (_name, input, href) => {
    expect(notificationHref(input)).toBe(href);
  });
});
