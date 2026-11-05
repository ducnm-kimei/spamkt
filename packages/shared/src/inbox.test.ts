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
  channelAccount: { id, displayName: 'Spa Q1' },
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
    ['091234567890', '091234567890'],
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

  it('caps unread counts and refuses non-http media links', () => {
    expect(conversationListItemSchema.safeParse({ ...item, unreadCount: 100 }).success).toBe(true);
    expect(conversationListItemSchema.safeParse({ ...item, unreadCount: 101 }).success).toBe(false);
    expect(inboxAttachmentSchema.safeParse({ ...attachment, url: 'ftp://x' }).success).toBe(false);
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
