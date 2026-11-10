import { describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { DbAccessError, sqlStateOf, type Tx } from '../../src/platform/db/index.js';
import {
  CONVERSATION_UPDATED_EVENT,
  CUSTOMER_ASSIGNEES_CHANGED_EVENT,
  CUSTOMER_MERGED_EVENT,
  customerAssigneesChangedEventSchema,
  customerMergedEventSchema,
  MESSAGE_STATUS_CHANGED_EVENT,
  messageStatusChangedEventSchema,
  NOTE_CREATED_EVENT,
  NOTE_DELETED_EVENT,
  noteCreatedEventSchema,
  noteDeletedEventSchema,
  NOTIFICATIONS_CHANGED_EVENT,
  notificationsChangedEventSchema,
  writeChatEvent,
} from '../../src/modules/chat/chat-events.js';
import { retryOutcome } from '../../src/modules/channel/inbound/core-consumer.js';

const payload = () => ({
  conversationId: uuidv7(),
  status: 'new' as const,
  lastMessageAt: new Date().toISOString(),
});
describe('chat event error boundary', () => {
  it.each(['40001', '40P01', '08006', '57014', '22P02'])(
    'preserves SQLSTATE %s without SQL or parameters',
    async (code) => {
      const secret = `private-sql-${uuidv7()}`;
      const tx = {
        execute: vi.fn().mockRejectedValue(
          Object.assign(new Error(secret), {
            cause: { code, query: secret, parameters: [secret] },
          }),
        ),
      } as unknown as Tx;
      try {
        await writeChatEvent(tx, CONVERSATION_UPDATED_EVENT, payload());
        throw new Error('EXPECTED_FAILURE');
      } catch (error) {
        expect(error).toMatchObject({ code: 'CHAT_EVENT_DB_FAILED' });
        expect(sqlStateOf(error)).toBe(code);
        expect(String(error)).not.toContain(secret);
        expect(JSON.stringify(error)).not.toContain(secret);
      }
    },
  );
  it.each([false, true])(
    'preserves DbAccessError identity and code, wrapped: %s',
    async (wrapped) => {
      const error = new DbAccessError('TENANT_ID_INVALID');
      const tx = {
        execute: vi.fn().mockRejectedValue(wrapped ? { cause: error } : error),
      } as unknown as Tx;
      await expect(writeChatEvent(tx, CONVERSATION_UPDATED_EVENT, payload())).rejects.toBe(error);
    },
  );
  it.each(['42501', '23505', '23503', 'P0001', '42703', '42P01', '57014'])(
    'counts SQLSTATE %s even when the error text resembles a network failure',
    (code) => {
      expect(
        retryOutcome(Object.assign(new Error('connection closed'), { cause: { code } })),
      ).toEqual({ kind: 'retry', code: 'PROCESS_FAILED' });
    },
  );
  it('counts an actual ChatEventError without SQLSTATE', async () => {
    const tx = {
      execute: vi.fn().mockRejectedValue(new Error('unexplained failure')),
    } as unknown as Tx;
    try {
      await writeChatEvent(tx, CONVERSATION_UPDATED_EVENT, payload());
      throw new Error('EXPECTED_FAILURE');
    } catch (error) {
      expect(error).toMatchObject({ code: 'CHAT_EVENT_DB_FAILED' });
      expect(sqlStateOf(error)).toBeUndefined();
      expect(retryOutcome(error)).toEqual({ kind: 'retry', code: 'PROCESS_FAILED' });
    }
  });
  it.each([
    [Object.assign(new Error('private'), { code: '40001' }), 'DB_40001'],
    [Object.assign(new Error('private'), { code: '08006' }), 'DB_08006'],
    [Object.assign(new Error('private'), { code: '53300' }), 'DB_53300'],
    [Object.assign(new Error('private'), { code: '57P01' }), 'DB_57P01'],
    [Object.assign(new Error('private'), { code: '40P01' }), 'DB_40P01'],
    [Object.assign(new Error('private'), { cause: { code: 'ECONNRESET' } }), 'DB_UNAVAILABLE'],
    [new Error('timeout exceeded when trying to connect'), 'DB_UNAVAILABLE'],
    [Object.assign(new Error('private'), { code: 'DB_POOL' }), 'DB_UNAVAILABLE'],
    [new DbAccessError('DB_CLOSED'), 'DB_CLOSED'],
    [new Error('unexplained processor failure'), 'PROCESS_FAILED'],
  ])('classifies retry without exposing error text', (error, code) => {
    expect(retryOutcome(error)).toEqual({ kind: 'retry', code });
  });
});

describe('message.status_changed (S2-14a)', () => {
  const status = () => ({
    conversationId: uuidv7(),
    messageId: uuidv7(),
    sentAt: new Date().toISOString(),
    status: 'queued' as const,
    error: null,
  });
  it('accepts the strict shape, with a code or null error', () => {
    expect(MESSAGE_STATUS_CHANGED_EVENT).toBe('message.status_changed');
    expect(messageStatusChangedEventSchema.safeParse(status()).success).toBe(true);
    const failed = { ...status(), status: 'failed', error: 'temporary' };
    expect(messageStatusChangedEventSchema.safeParse(failed).success).toBe(true);
  });
  it.each([
    ['text', { text: 'xin chao' }],
    ['threadId', { threadId: 'thr-1' }],
    ['unknown status', { status: 'sending' }],
    ['free-text error', { error: 'Lỗi gửi' }],
    ['non-uuid message', { messageId: 'm-1' }],
  ])('refuses %s', (_name, extra) => {
    const parsed = messageStatusChangedEventSchema.safeParse({ ...status(), ...extra });
    expect(parsed.success).toBe(false);
  });
  it('writeChatEvent refuses an extra key before touching the database', async () => {
    const execute = vi.fn();
    const tx = { execute } as unknown as Tx;
    const payload = { ...status(), text: 'xin chao' } as unknown as ReturnType<typeof status>;
    await expect(writeChatEvent(tx, MESSAGE_STATUS_CHANGED_EVENT, payload)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('customer.assignees_changed (S3-06a)', () => {
  const changed = () => ({
    customerId: uuidv7(),
    conversationId: uuidv7(),
    addedUserIds: [uuidv7()],
    removedUserIds: [] as string[],
    queueBefore: true,
    queueAfter: false,
  });
  it('accepts the strict shape: ids and two flags', () => {
    expect(CUSTOMER_ASSIGNEES_CHANGED_EVENT).toBe('customer.assignees_changed');
    expect(customerAssigneesChangedEventSchema.safeParse(changed()).success).toBe(true);
    const removed = { ...changed(), addedUserIds: [], removedUserIds: [uuidv7(), uuidv7()] };
    expect(customerAssigneesChangedEventSchema.safeParse(removed).success).toBe(true);
    const twenty = { ...changed(), addedUserIds: Array.from({ length: 20 }, () => uuidv7()) };
    expect(customerAssigneesChangedEventSchema.safeParse(twenty).success).toBe(true);
  });
  it.each([
    ['a name', { name: 'Nguyen Thi A' }],
    ['a kind', { kind: 'sale' }],
    ['non-uuid customer', { customerId: 'c-1' }],
    ['non-uuid conversation', { conversationId: 'thr-1' }],
    ['non-uuid added user', { addedUserIds: ['sale-1'] }],
    ['non-uuid removed user', { removedUserIds: ['sale-1'] }],
    ['21 added users', { addedUserIds: Array.from({ length: 21 }, () => uuidv7()) }],
    ['21 removed users', { removedUserIds: Array.from({ length: 21 }, () => uuidv7()) }],
    ['a non-boolean flag', { queueBefore: 'yes' }],
    ['a missing flag', { queueAfter: undefined }],
  ])('refuses %s', (_name, extra) => {
    const parsed = customerAssigneesChangedEventSchema.safeParse({ ...changed(), ...extra });
    expect(parsed.success).toBe(false);
  });
  it('writeChatEvent refuses an extra key before touching the database', async () => {
    const execute = vi.fn();
    const tx = { execute } as unknown as Tx;
    const payload = { ...changed(), text: 'xin chao' } as unknown as ReturnType<typeof changed>;
    await expect(writeChatEvent(tx, CUSTOMER_ASSIGNEES_CHANGED_EVENT, payload)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('note.created / note.deleted (S3-07a)', () => {
  const created = () => ({
    conversationId: uuidv7(),
    noteId: uuidv7(),
    authorUserId: uuidv7(),
    mentionedUserIds: [] as string[],
  });
  const deleted = () => ({ conversationId: uuidv7(), noteId: uuidv7() });
  it('accepts the strict shapes: ids only', () => {
    expect(NOTE_CREATED_EVENT).toBe('note.created');
    expect(NOTE_DELETED_EVENT).toBe('note.deleted');
    expect(noteCreatedEventSchema.safeParse(created()).success).toBe(true);
    const ten = { ...created(), mentionedUserIds: Array.from({ length: 10 }, () => uuidv7()) };
    expect(noteCreatedEventSchema.safeParse(ten).success).toBe(true);
    expect(noteDeletedEventSchema.safeParse(deleted()).success).toBe(true);
  });
  it.each([
    ['the body', { body: 'Goi lai chi luc 3h' }],
    ['an author name', { authorName: 'Nguyen Thi A' }],
    ['non-uuid note', { noteId: 'n-1' }],
    ['non-uuid mention', { mentionedUserIds: ['sale-1'] }],
    ['11 mentions', { mentionedUserIds: Array.from({ length: 11 }, () => uuidv7()) }],
    ['a missing author', { authorUserId: undefined }],
  ])('note.created refuses %s', (_name, extra) => {
    expect(noteCreatedEventSchema.safeParse({ ...created(), ...extra }).success).toBe(false);
  });
  it.each([
    ['the body', { body: 'Goi lai chi luc 3h' }],
    ['an author', { authorUserId: uuidv7() }],
    ['non-uuid conversation', { conversationId: 'thr-1' }],
  ])('note.deleted refuses %s', (_name, extra) => {
    expect(noteDeletedEventSchema.safeParse({ ...deleted(), ...extra }).success).toBe(false);
  });
  it('writeChatEvent refuses a body before touching the database', async () => {
    const execute = vi.fn();
    const tx = { execute } as unknown as Tx;
    const withBody = { ...created(), body: 'x' } as unknown as ReturnType<typeof created>;
    await expect(writeChatEvent(tx, NOTE_CREATED_EVENT, withBody)).rejects.toThrow();
    const gone = { ...deleted(), body: 'x' } as unknown as ReturnType<typeof deleted>;
    await expect(writeChatEvent(tx, NOTE_DELETED_EVENT, gone)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('notifications.changed (S3-07b)', () => {
  const ids = (n: number) => Array.from({ length: n }, () => uuidv7());
  it('accepts the strict shape: 1..50 user ids', () => {
    expect(NOTIFICATIONS_CHANGED_EVENT).toBe('notifications.changed');
    expect(notificationsChangedEventSchema.safeParse({ userIds: ids(1) }).success).toBe(true);
    expect(notificationsChangedEventSchema.safeParse({ userIds: ids(50) }).success).toBe(true);
  });
  it.each([
    ['no id', { userIds: [] }],
    ['51 ids', { userIds: ids(51) }],
    ['a non-uuid id', { userIds: ['sale-1'] }],
    ['an extra key', { userIds: ids(1), kind: 'mention' }],
    ['a count', { userIds: ids(1), unreadCount: 3 }],
  ])('refuses %s', (_name, value) => {
    expect(notificationsChangedEventSchema.safeParse(value).success).toBe(false);
  });
  it('writeChatEvent refuses an empty list before touching the database', async () => {
    const execute = vi.fn();
    const tx = { execute } as unknown as Tx;
    await expect(
      writeChatEvent(tx, NOTIFICATIONS_CHANGED_EVENT, { userIds: [] }),
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('customer.merged (S3-11e)', () => {
  const merged = () => ({ keptCustomerId: uuidv7(), mergedCustomerId: uuidv7() });
  it('accepts the strict shape: two customer ids', () => {
    expect(CUSTOMER_MERGED_EVENT).toBe('customer.merged');
    const value = merged();
    expect(customerMergedEventSchema.parse(value)).toEqual(value);
  });
  it.each([
    ['no merged id', { keptCustomerId: uuidv7() }],
    ['a non-uuid id', { keptCustomerId: uuidv7(), mergedCustomerId: 'm-1' }],
    ['a name', { ...merged(), fullName: 'Nguyen Thi A' }],
    ['a Zalo uid', { ...merged(), zaloUid: 'zuid-synthetic' }],
    ['the moved counts', { ...merged(), moved: { identities: 1 } }],
  ])('refuses %s', (_name, value) => {
    expect(customerMergedEventSchema.safeParse(value).success).toBe(false);
  });
  it('writeChatEvent refuses an extra key before touching the database', async () => {
    const execute = vi.fn();
    const tx = { execute } as unknown as Tx;
    const extra = { ...merged(), phone: '+84912345678' } as unknown as ReturnType<typeof merged>;
    await expect(writeChatEvent(tx, CUSTOMER_MERGED_EVENT, extra)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
