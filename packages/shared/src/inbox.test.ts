import { describe, expect, it } from 'vitest';
import {
  conversationDetailSchema,
  conversationDoneBodySchema,
  conversationListItemSchema,
  conversationListQuerySchema,
  inboxAttachmentSchema,
  inboxMessageSchema,
  markReadBodySchema,
  maskPhonesInText,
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
  status: 'new',
  lastMessageAt: at,
  lastMessagePreview: 'Chào',
  lastMessageDirection: 'inbound',
  unreadCount: 3,
} as const;
const detail = {
  ...item,
  statusAt: at,
  canSend: true,
  channelAccount: { id, displayName: 'Spa Q1', removed: false },
  customer: { id, displayName: 'Lan', primaryBranchId: id, primaryBranchName: 'Q1', phone: null },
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
    expect(conversationListQuerySchema.parse({ limit: '50' }).limit).toBe(50);
    expect(conversationListQuerySchema.safeParse({ branchIds: id }).success).toBe(false);
    for (const queue of ['unassigned', 'exclude']) {
      expect(conversationListQuerySchema.parse({ queue }).queue).toBe(queue);
    }
    expect(conversationListQuerySchema.safeParse({ queue: 'all' }).success).toBe(false);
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
    expect(account({ id, displayName: null, removed: true })).toBe(true);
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
      channelAccount: { id, displayName, removed: false },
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
