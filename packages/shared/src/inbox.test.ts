import { describe, expect, it } from 'vitest';
import { CAMPAIGN_PUSH_KINDS } from './push.ts';
import {
  CHAT_NOTE_ERROR_CODES,
  conversationDetailSchema,
  conversationDoneBodySchema,
  conversationListItemSchema,
  conversationListQuerySchema,
  createNoteBodySchema,
  inboxAttachmentSchema,
  inboxMessageSchema,
  INTERNAL_NOTE_BODY_MAX,
  internalNoteSchema,
  markNotificationsReadBodySchema,
  markNotificationsReadResultSchema,
  markReadBodySchema,
  maskPhonesInText,
  MENTION_MAX,
  MENTIONABLE_MAX,
  mentionableListSchema,
  mentionableQuerySchema,
  NOTE_DELETE_WINDOW_MINUTES,
  notePageQuerySchema,
  notePageSchema,
  NOTIFICATION_KINDS,
  notificationItemSchema,
  notificationListQuerySchema,
  notificationListSchema,
  sendMessageBodySchema,
} from './inbox.ts';

const id = '01900000-0000-7000-8000-000000000001';
const at = '2026-11-05T01:02:03.456Z';
const item = {
  id,
  branchId: id,
  branchName: 'Q1',
  channelAccountId: id,
  threadType: 'user',
  customerId: id,
  name: 'Lan',
  avatarName: 'Lan',
  avatarUrl: null,
  status: 'new',
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariant 7: neutral SLA fixture.
  awaitingReplySince: null,
  slaOverdue: false,
  lastMessageAt: at,
  lastMessagePreview: 'Chào',
  lastMessageDirection: 'inbound',
  unreadCount: 3,
} as const;
const detail = {
  ...item,
  statusAt: at,
  canSend: true,
  canViewRecalled: true,
  channelAccount: { id, displayName: 'Spa Q1', removed: false, needsReconnect: false },
  customer: {
    id,
    displayName: 'Lan',
    phone: null,
    optedOut: false,
  },
};
const attachment = {
  id,
  kind: 'photo',
  status: 'stored',
  mimeType: 'image/jpeg',
  sizeBytes: 10,
  width: 1,
  height: 1,
  fileName: null,
  url: 'https://s3.example.vn/a',
  thumbnailUrl: null,
  errorCode: null,
};
const message = {
  id,
  sentAt: at,
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
  text: 'Hi',
  recalled: false,
  sendStatus: null,
  sendError: null,
  externalMessageId: null,
  sentBy: null,
  senderName: null,
  attachments: [attachment],
};

describe('maskPhonesInText', () => {
  it.each([
    ['0912345678', '09xx xxx 678'],
    ['0912 345 678', '09xx xxx 678'],
    ['0912.345.678', '09xx xxx 678'],
    ['0912-345-678', '09xx xxx 678'],
    ['+84912345678', '09xx xxx 678'],
    ['84912345678', '09xx xxx 678'],
    ['Lan 0912345678 Q1', 'Lan 09xx xxx 678 Q1'],
    ['0912345678 / 0987654321', '09xx xxx 678 / 09xx xxx 321'],
    ['Phòng 101', 'Phòng 101'],
    ['012345', '012345'],
    ['12345678', '12345678'],
    ['091234567890', 'xxxx xxx 890'],
    ['02838123456', 'xxxx xxx 456'],
    ['+840912345678', '09xx xxx 678'],
    ['(+84)912345678', '09xx xxx 678'],
    ['Lan (+84) 912-345-678.', 'Lan 09xx xxx 678.'],
    ['(091) 234 5678', '09xx xxx 678'],
    ['+1 415 555 2671', 'xxxx xxx 671'],
    ['+44 20 7946 0958', 'xxxx xxx 958'],
    ['', ''],
  ])('%j → %j', (input, output) => {
    const masked = maskPhonesInText(input);
    expect(masked).toBe(output);
    if (input !== output) expect(masked).not.toMatch(/[0-9]{6}/);
  });
});

describe('inbox schemas', () => {
  it.each(['0', '51', 'abc', '1.5'])('rejects list limit %j', (limit) => {
    expect(conversationListQuerySchema.safeParse({ limit }).success).toBe(false);
  });

  it('defaults the limit and refuses unknown keys or queue values', () => {
    expect(conversationListQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(conversationListQuerySchema.parse({ q: '  Lan ' }).q).toBe('Lan');
    expect(conversationListQuerySchema.safeParse({ q: '   ' }).success).toBe(false);
    expect(conversationListQuerySchema.safeParse({ q: 'x'.repeat(101) }).success).toBe(false);
    expect(conversationListQuerySchema.safeParse({ q: '😀'.repeat(100) }).success).toBe(true);
    expect(conversationListQuerySchema.safeParse({ q: '😀'.repeat(101) }).success).toBe(false);
    expect(conversationListQuerySchema.parse({ limit: '50' }).limit).toBe(50);
    expect(conversationListQuerySchema.safeParse({ branchIds: id }).success).toBe(false);
    for (const queue of ['unassigned', 'exclude']) {
      expect(conversationListQuerySchema.parse({ queue }).queue).toBe(queue);
    }
    expect(conversationListQuerySchema.safeParse({ queue: 'all' }).success).toBe(false);
  });

  // S3-17a; US-INB-17; brainstorm §3.1: server-side unread / assignee / tag filters.
  it('accepts unread=true only', () => {
    expect(conversationListQuerySchema.parse({ unread: 'true' }).unread).toBe('true');
    for (const unread of ['1', 'false', 'yes', '', true]) {
      expect(conversationListQuerySchema.safeParse({ unread }).success, String(unread)).toBe(false);
    }
  });

  it.each(['assigneeUserId', 'tagId'] as const)('%s: a UUID, lower-cased', (key) => {
    const upper = '0190A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B';
    expect(conversationListQuerySchema.parse({ [key]: upper })[key]).toBe(upper.toLowerCase());
    for (const bad of ['abc', '', '0190a1b2-c3d4-7e5f-8a9b']) {
      expect(conversationListQuerySchema.safeParse({ [key]: bad }).success, bad).toBe(false);
    }
  });

  it('combines the new filters with the existing ones', () => {
    const parsed = conversationListQuerySchema.parse({
      unread: 'true',
      sla: 'overdue',
      queue: 'exclude',
      assigneeUserId: id,
      tagId: id,
    });
    expect(parsed).toMatchObject({ unread: 'true', assigneeUserId: id, tagId: id });
  });

  it.each([
    ['list item', conversationListItemSchema, item],
    ['detail', conversationDetailSchema, detail],
    ['message', inboxMessageSchema, message],
    ['attachment', inboxAttachmentSchema, attachment],
  ] as const)('%s accepts the contract and rejects provider/storage keys', (_n, schema, value) => {
    expect(schema.safeParse(value).success).toBe(true);
    for (const key of ['threadId', 'sourceUrl', 'zaloMsgId', 'senderUid']) {
      expect(schema.safeParse({ ...value, [key]: 'x' }).success, key).toBe(false);
    }
  });

  it('requires a boolean recalled-content display flag', () => {
    const missing: Partial<typeof detail> = { ...detail };
    delete missing.canViewRecalled;
    expect(conversationDetailSchema.safeParse(missing).success).toBe(false);
    expect(conversationDetailSchema.safeParse({ ...detail, canViewRecalled: false }).success).toBe(
      true,
    );
    expect(conversationDetailSchema.safeParse({ ...detail, canViewRecalled: 'true' }).success).toBe(
      false,
    );
  });

  it('parses the customer panel without branch fields (S15-07c, ADR 0003 M19)', () => {
    expect(conversationDetailSchema.parse(detail).customer).toEqual({
      id,
      displayName: 'Lan',
      phone: null,
      optedOut: false,
    });
  });

  it.each([
    { primaryBranchId: id },
    { primaryBranchName: 'Q1' },
    { primaryBranchId: null },
    { primaryBranchName: null },
    { primaryBranchId: id, primaryBranchName: 'Q1' },
    { primaryBranchId: null, primaryBranchName: null },
  ])('rejects stale customer panel branch fields %j', (fields) => {
    expect(
      conversationDetailSchema.safeParse({
        ...detail,
        customer: { ...detail.customer, ...fields },
      }).success,
    ).toBe(false);
  });

  it('detail phone is E.164 or the masked form only', () => {
    const withPhone = (phone: string) => ({ ...detail, customer: { ...detail.customer, phone } });
    expect(conversationDetailSchema.safeParse(withPhone('+84912345678')).success).toBe(true);
    expect(conversationDetailSchema.safeParse(withPhone('09xx xxx 678')).success).toBe(true);
    expect(conversationDetailSchema.safeParse(withPhone('0912345678')).success).toBe(false);
    expect(
      conversationDetailSchema.safeParse({ ...detail, customer: { ...detail.customer, x: 1 } })
        .success,
    ).toBe(false);
  });

  it('detail canSend and channelAccount.removed are required booleans (S2-17a)', () => {
    const withoutCanSend: Partial<typeof detail> = { ...detail };
    delete withoutCanSend.canSend;
    expect(conversationDetailSchema.safeParse(withoutCanSend).success).toBe(false);
    expect(conversationDetailSchema.safeParse({ ...detail, canSend: 'true' }).success).toBe(false);
    expect(conversationDetailSchema.safeParse({ ...detail, canSend: false }).success).toBe(true);
    const account = (channelAccount: Record<string, unknown>) =>
      conversationDetailSchema.safeParse({ ...detail, channelAccount }).success;
    expect(account({ id, displayName: null, removed: true, needsReconnect: false })).toBe(true);
    expect(account({ id, displayName: null })).toBe(false);
    expect(account({ id, displayName: null, removed: 1 })).toBe(false);
    expect(account({ id, displayName: null, removed: false, lifecycle: 'removed' })).toBe(false);
  });

  it('caps unread counts and refuses non-http media links', () => {
    expect(conversationListItemSchema.safeParse({ ...item, unreadCount: 100 }).success).toBe(true);
    expect(conversationListItemSchema.safeParse({ ...item, unreadCount: 101 }).success).toBe(false);
    expect(inboxAttachmentSchema.safeParse({ ...attachment, url: 'ftp://x' }).success).toBe(false);
  });

  it('counts lengths in code points like char_length (emoji are 2 UTF-16 units)', () => {
    const emoji = (n: number) => '😀'.repeat(n);
    const preview = (p: string) => ({ ...item, lastMessagePreview: p });
    expect(conversationListItemSchema.safeParse(preview(emoji(100))).success).toBe(true);
    expect(conversationListItemSchema.safeParse(preview(emoji(101))).success).toBe(false);
    const named = (name: string) => conversationListItemSchema.safeParse({ ...item, name }).success;
    expect([named(emoji(2000)), named(emoji(2001)), named('')]).toEqual([true, false, false]);
    const account = (displayName: string) => ({
      ...detail,
      channelAccount: { id, displayName, removed: false, needsReconnect: false },
    });
    expect(conversationDetailSchema.safeParse(account(emoji(200))).success).toBe(true);
    expect(conversationDetailSchema.safeParse(account(emoji(201))).success).toBe(false);
    expect(inboxMessageSchema.safeParse({ ...message, text: emoji(20000) }).success).toBe(true);
    expect(inboxMessageSchema.safeParse({ ...message, text: emoji(20001) }).success).toBe(false);
    const file = (fileName: string) => ({ ...attachment, fileName });
    expect(inboxAttachmentSchema.safeParse(file(emoji(2000))).success).toBe(true);
    expect(inboxAttachmentSchema.safeParse(file(emoji(2001))).success).toBe(false);
  });

  it('read and done bodies are strict', () => {
    expect(markReadBodySchema.safeParse({}).success).toBe(true);
    expect(markReadBodySchema.safeParse({ messageId: id }).success).toBe(true);
    expect(markReadBodySchema.safeParse({ messageId: 'x' }).success).toBe(false);
    expect(markReadBodySchema.safeParse({ extra: 1 }).success).toBe(false);
    expect(conversationDoneBodySchema.safeParse({}).success).toBe(true);
    expect(conversationDoneBodySchema.safeParse({ status: 'done' }).success).toBe(false);
  });
});

describe('sendMessageBodySchema (S2-14a)', () => {
  const key = '01900000-0000-7000-8000-0000000000ab';
  const parse = (body: unknown) => sendMessageBodySchema.safeParse(body);
  const emojis = '😀'.repeat(4000);
  it.each([
    ['valid', { externalMessageId: key, text: 'Chào chị' }, true],
    ['blank', { externalMessageId: key, text: '' }, false],
    ['whitespace only', { externalMessageId: key, text: ' \n\t ' }, false],
    ['4000 code points (8000 UTF-16 units)', { externalMessageId: key, text: emojis }, true],
    ['4001 code points', { externalMessageId: key, text: 'a'.repeat(4001) }, false],
    ['extra key', { externalMessageId: key, text: 'x', quote: 'y' }, false],
    ['non-uuid key', { externalMessageId: 'abc', text: 'x' }, false],
    ['missing text', { externalMessageId: key }, false],
    ['text not a string', { externalMessageId: key, text: 1 }, false],
    ['NUL inside', { externalMessageId: key, text: 'Chào\u0000chị' }, false],
    ['NUL only', { externalMessageId: key, text: '\u0000' }, false],
    ['lone lead surrogate', { externalMessageId: key, text: 'Chào\ud83d' }, false],
    ['lone trail surrogate', { externalMessageId: key, text: '\ude00chị' }, false],
    ['surrogate pair (emoji)', { externalMessageId: key, text: 'Chào 😀' }, true],
  ] as const)('%s', (_name, body, ok) => {
    expect(parse(body).success).toBe(ok);
  });

  it('lowercases the key and keeps the text exactly as written', () => {
    const text = '  \n  Chào chị\n';
    const parsed = parse({ externalMessageId: key.toUpperCase(), text });
    expect(parsed.data).toEqual({ externalMessageId: key, text });
    expect(emojis).toHaveLength(8000);
  });
});

describe('internal note schemas (S3-07a)', () => {
  const parse = (body: unknown) => createNoteBodySchema.safeParse(body);
  it('fixes the limits and the error code', () => {
    expect(INTERNAL_NOTE_BODY_MAX).toBe(4000);
    expect(NOTE_DELETE_WINDOW_MINUTES).toBe(15);
    expect(CHAT_NOTE_ERROR_CODES).toEqual({
      NOTE_DELETE_EXPIRED: 'NOTE_DELETE_EXPIRED',
      MENTION_NOT_ALLOWED: 'MENTION_NOT_ALLOWED',
    });
  });
  it.each([
    ['1 code point', { body: 'a' }, true],
    ['4000 code points (emoji, 8000 UTF-16 units)', { body: '😀'.repeat(4000) }, true],
    ['4001 code points', { body: 'a'.repeat(4001) }, false],
    ['empty', { body: '' }, false],
    ['whitespace only', { body: ' \n\t ' }, false],
    ['NUL inside', { body: 'Ghi\u0000chu' }, false],
    ['lone surrogate', { body: 'Ghi\ud83d' }, false],
    ['extra key', { body: 'x', mentions: [] }, false],
    ['missing body', {}, false],
    ['body not a string', { body: 1 }, false],
  ] as const)('createNoteBodySchema: %s', (_name, body, ok) => {
    expect(parse(body).success).toBe(ok);
  });
  it('keeps the body exactly as written', () => {
    const body = '  \n Goi lai chi luc 3h\n';
    expect(parse({ body }).data).toEqual({ body, mentionUserIds: [] });
  });

  const note = {
    id,
    conversationId: id,
    createdAt: at,
    author: { id, name: 'Nhan Vien A' },
    body: 'Khach thich phong rieng',
    deleted: false,
    canDelete: true,
    mentions: [],
  };
  it('internalNoteSchema is strict; a deleted note has a null body', () => {
    expect(internalNoteSchema.safeParse(note).success).toBe(true);
    const deleted = { ...note, body: null, deleted: true, canDelete: false };
    expect(internalNoteSchema.safeParse(deleted).success).toBe(true);
    expect(internalNoteSchema.safeParse({ ...note, authorPhone: '0901234567' }).success).toBe(
      false,
    );
    const author = { ...note.author, email: 'a@b.c' };
    expect(internalNoteSchema.safeParse({ ...note, author }).success).toBe(false);
    expect(internalNoteSchema.safeParse({ ...note, body: '' }).success).toBe(false);
    expect(internalNoteSchema.safeParse({ ...note, createdAt: 'yesterday' }).success).toBe(false);
    const missing: Partial<typeof note> = { ...note };
    delete missing.canDelete;
    expect(internalNoteSchema.safeParse(missing).success).toBe(false);
  });
  it('a page of notes and its query (same limits as the message page)', () => {
    expect(notePageSchema.safeParse({ items: [note], nextCursor: null }).success).toBe(true);
    expect(notePageSchema.safeParse({ items: [note], nextCursor: null, total: 1 }).success).toBe(
      false,
    );
    expect(notePageQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(notePageQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
    expect(notePageQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(notePageQuerySchema.safeParse({ before: 'x' }).success).toBe(false);
  });
});

describe('mention schemas (S3-07b)', () => {
  const uid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const parse = (body: unknown) => createNoteBodySchema.safeParse(body);
  it('fixes the limits', () => {
    expect(MENTION_MAX).toBe(10);
    expect(MENTIONABLE_MAX).toBe(20);
  });
  it('mentionUserIds: default [], up to 10, lower-cased, duplicates merged', () => {
    expect(parse({ body: 'x' }).data?.mentionUserIds).toEqual([]);
    const ten = Array.from({ length: 10 }, (_, i) => uid(i));
    expect(parse({ body: 'x', mentionUserIds: ten }).data?.mentionUserIds).toEqual(ten);
    expect(parse({ body: 'x', mentionUserIds: [...ten, uid(10)] }).success).toBe(false);
    const upper = 'ABCDEF00-0000-7000-8000-00000000000A';
    expect(
      parse({ body: 'x', mentionUserIds: [upper, upper.toLowerCase()] }).data?.mentionUserIds,
    ).toEqual([upper.toLowerCase()]);
    expect(parse({ body: 'x', mentionUserIds: ['sale-1'] }).success).toBe(false);
    expect(parse({ body: 'x', mentionUserIds: uid(1) }).success).toBe(false);
  });
  it('mentionableQuerySchema: q is 0..100 code points, nothing else', () => {
    expect(mentionableQuerySchema.parse({})).toEqual({});
    expect(mentionableQuerySchema.parse({ q: '' })).toEqual({ q: '' });
    expect(mentionableQuerySchema.safeParse({ q: '😀'.repeat(100) }).success).toBe(true);
    expect(mentionableQuerySchema.safeParse({ q: 'a'.repeat(101) }).success).toBe(false);
    expect(mentionableQuerySchema.safeParse({ q: ['a', 'b'] }).success).toBe(false);
    expect(mentionableQuerySchema.safeParse({ limit: '5' }).success).toBe(false);
  });
  it('mentionableListSchema is strict, at most 20 items', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ userId: uid(i), name: `NV ${i}` }));
    expect(mentionableListSchema.safeParse({ items }).success).toBe(true);
    const more = [...items, { userId: uid(20), name: 'NV 20' }];
    expect(mentionableListSchema.safeParse({ items: more }).success).toBe(false);
    expect(mentionableListSchema.safeParse({ items, nextCursor: null }).success).toBe(false);
    const phone = [{ userId: uid(1), name: 'NV', phone: '0901234567' }];
    expect(mentionableListSchema.safeParse({ items: phone }).success).toBe(false);
  });
});

describe('notification schemas (S3-07c)', () => {
  const uid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const entry = {
    id,
    kind: 'mention',
    createdAt: at,
    readAt: null,
    conversation: { id, name: 'Chi Lan' },
    noteId: id,
    campaign: null,
  };
  it('names the kinds of the notifications table', () => {
    expect(NOTIFICATION_KINDS).toEqual([
      'mention',
      'assigned',
      'queue',
      'sla',
      'appointment_pending',
      'appointment_pending_overdue',
      'appointment_assigned',
      'appointment_proposal_failed',
      'time_off_requested',
      'time_off_decided',
      'shift_changed',
      'appointments_affected',
      'campaign_pending_approval',
      'campaign_decided',
      'campaign_auto_paused',
      'campaign_ending',
      'campaign_ended',
      'inventory_alert',
    ]);
  });
  it('the query: limit 1..50, default 20, an optional cursor, nothing else', () => {
    expect(notificationListQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(notificationListQuerySchema.parse({ limit: '50', cursor: 'abc' })).toEqual({
      limit: 50,
      cursor: 'abc',
    });
    for (const limit of ['0', '51', '2.5', '-1', 'x']) {
      expect(notificationListQuerySchema.safeParse({ limit }).success, limit).toBe(false);
    }
    expect(notificationListQuerySchema.safeParse({ unread: 'true' }).success).toBe(false);
  });
  it('an item is strict; out of scope it carries no conversation and no note', () => {
    expect(notificationItemSchema.parse(entry)).toEqual(entry);
    const hidden = { ...entry, kind: 'assigned', conversation: null, noteId: null, campaign: null };
    expect(notificationItemSchema.parse(hidden)).toEqual(hidden);
    const inventory = { ...hidden, kind: 'inventory_alert' };
    expect(notificationItemSchema.parse(inventory)).toEqual(inventory);
    expect(
      notificationItemSchema.safeParse({ ...inventory, counts: { lowStock: 1 } }).success,
    ).toBe(false);
    for (const kind of [
      'time_off_requested',
      'time_off_decided',
      'shift_changed',
      'appointments_affected',
    ]) {
      const shift = { ...entry, kind, conversation: null, noteId: null };
      expect(notificationItemSchema.parse(shift), kind).toEqual(shift);
    }
    for (const kind of CAMPAIGN_PUSH_KINDS) {
      const campaign = { ...entry, kind, conversation: null, noteId: null, campaign: { id } };
      expect(notificationItemSchema.parse(campaign), kind).toEqual(campaign);
    }
    expect(
      notificationItemSchema.safeParse({ ...entry, campaign: { id, name: 'x' } }).success,
    ).toBe(false);
    expect(notificationItemSchema.safeParse({ ...entry, readAt: at }).success).toBe(true);
    for (const key of ['customerId', 'title', 'body', 'refId', 'userId']) {
      expect(notificationItemSchema.safeParse({ ...entry, [key]: 'x' }).success, key).toBe(false);
    }
    const leaky = { ...entry, conversation: { id, name: 'x', customerId: id } };
    expect(notificationItemSchema.safeParse(leaky).success).toBe(false);
    expect(notificationItemSchema.safeParse({ ...entry, kind: 'message' }).success).toBe(false);
    const nameless = { ...entry, conversation: { id, name: null } };
    expect(notificationItemSchema.safeParse(nameless).success).toBe(true);
  });
  it('the list: items, nextCursor, unreadCount 0..100', () => {
    const list = { items: [entry], nextCursor: null, unreadCount: 100 };
    expect(notificationListSchema.parse(list)).toEqual(list);
    expect(notificationListSchema.safeParse({ ...list, unreadCount: 101 }).success).toBe(false);
    expect(notificationListSchema.safeParse({ ...list, total: 3 }).success).toBe(false);
  });
  it('mark read: exactly one of { ids: 1..100 } or { all: true }', () => {
    const ids = Array.from({ length: 100 }, (_, i) => uid(i));
    expect(markNotificationsReadBodySchema.parse({ ids })).toEqual({ ids });
    expect(markNotificationsReadBodySchema.parse({ all: true })).toEqual({ all: true });
    const upper = 'ABCDEF00-0000-7000-8000-00000000000A';
    expect(markNotificationsReadBodySchema.parse({ ids: [upper] })).toEqual({
      ids: [upper.toLowerCase()],
    });
    const bad: unknown[] = [
      {},
      { ids: [] },
      { ids: [...ids, uid(100)] },
      { ids: ['x'] },
      { all: false },
      { all: 'true' },
      { ids: [uid(1)], all: true },
      { all: true, extra: 1 },
      { ids: [uid(1)], extra: 1 },
      null,
    ];
    for (const body of bad) {
      expect(markNotificationsReadBodySchema.safeParse(body).success, JSON.stringify(body)).toBe(
        false,
      );
    }
    expect(markNotificationsReadResultSchema.parse({ unreadCount: 0 })).toEqual({ unreadCount: 0 });
    expect(markNotificationsReadResultSchema.safeParse({ unreadCount: 0, x: 1 }).success).toBe(
      false,
    );
  });
});

describe('avatarUrl on conversations (S26-02c)', () => {
  const signed = 'https://s.test/a?X-Amz-Expires=300';
  it.each([null, signed])('list item and detail accept avatarUrl %j', (avatarUrl) => {
    expect(conversationListItemSchema.parse({ ...item, avatarUrl }).avatarUrl).toBe(avatarUrl);
    expect(conversationDetailSchema.parse({ ...detail, avatarUrl }).avatarUrl).toBe(avatarUrl);
  });
  it.each([
    ['missing', undefined],
    ['javascript scheme', 'javascript:x'],
    ['ftp scheme', 'ftp://x'],
    ['not a URL', 'avatar.webp'],
  ])('rejects avatarUrl %s', (_, value) => {
    const rest: Record<string, unknown> = { ...item };
    delete rest.avatarUrl;
    const detailRest: Record<string, unknown> = { ...detail };
    delete detailRest.avatarUrl;
    const listBody = value === undefined ? rest : { ...item, avatarUrl: value };
    const detailBody = value === undefined ? detailRest : { ...detail, avatarUrl: value };
    expect(conversationListItemSchema.safeParse(listBody).success).toBe(false);
    expect(conversationDetailSchema.safeParse(detailBody).success).toBe(false);
  });
  it.each(['sourceUrl', 'storageKey'])('rejects an extra %s key', (key) => {
    expect(conversationListItemSchema.safeParse({ ...item, [key]: 'x' }).success).toBe(false);
    expect(conversationDetailSchema.safeParse({ ...detail, [key]: 'x' }).success).toBe(false);
  });
});
