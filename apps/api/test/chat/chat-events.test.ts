import { describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { DbAccessError, sqlStateOf, type Tx } from '../../src/platform/db/index.js';
import {
  CONVERSATION_UPDATED_EVENT,
  MESSAGE_STATUS_CHANGED_EVENT,
  messageStatusChangedEventSchema,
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
