import { describe, expect, it } from 'vitest';
import * as shared from '@spamkt/shared';
import {
  SESSION_STATES,
  UNKNOWN_MSG_TYPE,
  accountScopeSchema,
  inboundEventSchema,
  inboundMessageSchema,
  inboundRecallSchema,
  mediaRefSchema,
  sendCommandSchema,
  sendResultSchema,
  sessionStatusSchema,
  type AccountScope,
  type InboundMessage,
  type SendCommand,
} from '@spamkt/shared';

const TENANT = '0192f0a0-0000-7000-8000-000000000001';
const ACCOUNT_A = '0192f0a0-0000-7000-8000-00000000000a';
const MSG_ID = '0192f0a0-0000-7000-8000-0000000000f1';
const scopeA: AccountScope = {
  tenantId: TENANT,
  channelAccountId: ACCOUNT_A,
  kind: 'zalo_personal',
};

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    type: 'message',
    tenantId: TENANT,
    channelAccountId: ACCOUNT_A,
    externalEventId: '7700001',
    cliMsgId: '1700000000001',
    threadType: 'user',
    threadId: '4400001',
    senderUid: '4400001',
    senderName: 'Khách A',
    direction: 'inbound',
    origin: 'customer',
    externalMessageId: null,
    msgType: 'webchat',
    ts: '2026-10-19T03:00:00.000Z',
    quoteMsgId: null,
    text: 'Chào spa',
    attachment: null,
    ...overrides,
  };
}

function command(overrides: Partial<SendCommand> = {}): SendCommand {
  return {
    tenantId: TENANT,
    channelAccountId: ACCOUNT_A,
    externalMessageId: MSG_ID,
    origin: 'staff',
    priority: 'manual',
    threadType: 'user',
    threadId: '4400001',
    content: { type: 'text', text: 'Dạ spa chào chị' },
    quoteMsgId: null,
    ...overrides,
  };
}

const photo = {
  href: 'https://cdn.example.test/p.jpg',
  thumb: 'https://cdn.example.test/t.jpg',
  description: null,
  params: '{"width":800}',
};

describe('inbound messages', () => {
  it.each(['webchat', 'chat.sticker', 'chat.photo', 'chat.video.msg', 'share.file', 'chat.voice'])(
    'accepts a %s message',
    (msgType) => {
      const attachment = msgType === 'webchat' ? null : photo;
      expect(inboundEventSchema.parse(message({ msgType, attachment }))).toMatchObject({ msgType });
    },
  );

  it('keeps unknown msgTypes, quotes and group threads', () => {
    const parsed = inboundEventSchema.parse(
      message({ msgType: 'chat.todo.new', threadType: 'group', quoteMsgId: '7700000', text: null }),
    );
    expect(parsed).toMatchObject({ msgType: 'chat.todo.new', threadType: 'group' });
  });

  // Invariant 4: rejecting a real message over a cosmetic field would lose it.
  it('never rejects a message over cosmetic fields', () => {
    const parsed = inboundMessageSchema.parse({
      ...message(),
      msgType: null,
      cliMsgId: '',
      senderUid: '',
      senderName: 42,
      quoteMsgId: null,
      attachment: { href: 'not a url', thumb: '', description: '', params: null, size: 3 },
    });
    expect(parsed).toMatchObject({
      msgType: UNKNOWN_MSG_TYPE,
      cliMsgId: null,
      senderUid: null,
      senderName: null,
      attachment: { href: 'not a url', thumb: null, description: null, params: null },
    });
    expect(inboundMessageSchema.parse({ ...message(), msgType: '' }).msgType).toBe('unknown');
    expect(
      inboundMessageSchema.parse({ ...message(), attachment: { ...photo, thumb: '' } }),
    ).toMatchObject({ attachment: { href: photo.href, thumb: null } });
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing channelAccountId', { channelAccountId: undefined }],
    ['a non-uuid tenantId', { tenantId: 'tenant-1' }],
    ['an empty externalEventId', { externalEventId: ' ' }],
    ['a missing threadId', { threadId: null }],
    ['a timestamp with offset', { ts: '2026-10-19T10:00:00+07:00' }],
    ['an unknown origin', { origin: 'crm' }],
    ['an extra field', { cookie: 'secret' }],
  ])('rejects a message with %s', (_label, overrides) => {
    expect(inboundEventSchema.safeParse({ ...message(), ...overrides }).success).toBe(false);
  });

  it('requires direction, origin and externalMessageId to agree', () => {
    const ok = [
      { direction: 'inbound', origin: 'customer', externalMessageId: null },
      { direction: 'outbound', origin: 'staff', externalMessageId: MSG_ID },
      { direction: 'outbound', origin: 'campaign', externalMessageId: MSG_ID },
      // An outbound echo the gateway could not correlate: typed on the spa's phone.
      { direction: 'outbound', origin: 'other_device', externalMessageId: null },
    ] as const;
    for (const fields of ok)
      expect(inboundMessageSchema.parse(message(fields))).toMatchObject(fields);
    const bad = [
      { direction: 'inbound', origin: 'staff', externalMessageId: MSG_ID },
      { direction: 'inbound', origin: 'other_device', externalMessageId: null },
      { direction: 'outbound', origin: 'customer', externalMessageId: null },
      { direction: 'outbound', origin: 'staff', externalMessageId: null },
      { direction: 'inbound', origin: 'customer', externalMessageId: MSG_ID },
      { direction: 'outbound', origin: 'other_device', externalMessageId: MSG_ID },
    ] as const;
    for (const fields of bad) {
      expect(inboundEventSchema.safeParse(message(fields)).success).toBe(false);
    }
  });
});

describe('recall, status and scope', () => {
  const at = '2026-10-19T03:00:00.000Z';
  const scope = { tenantId: TENANT, channelAccountId: ACCOUNT_A };
  const recall = {
    type: 'recall',
    ...scope,
    externalEventId: '7700009',
    recalledMsgId: '7700001',
    threadType: 'user',
    threadId: '4400001',
    senderUid: 'uid-spa',
    isSelf: true,
    ts: at,
  };

  it('carries isSelf on recalls so the core can attribute them', () => {
    expect(inboundEventSchema.parse(recall)).toMatchObject({ type: 'recall', isSelf: true });
    expect(inboundRecallSchema.safeParse({ ...recall, isSelf: undefined }).success).toBe(false);
  });

  it('accepts every session state and the optional selfUid', () => {
    for (const state of SESSION_STATES) {
      const status = { ...scope, state, reason: null, closeCode: null, lastProbeAt: null, at };
      expect(sessionStatusSchema.parse(status).state).toBe(state);
    }
    const base = {
      ...scope,
      state: 'connected',
      reason: null,
      closeCode: null,
      lastProbeAt: at,
      at,
    };
    expect(sessionStatusSchema.parse({ ...base, selfUid: 'uid-spa' }).selfUid).toBe('uid-spa');
    expect(accountScopeSchema.parse({ ...scopeA, selfUid: 'uid-spa' }).selfUid).toBe('uid-spa');
    expect(sessionStatusSchema.safeParse({ ...base, state: 'starting' }).success).toBe(false);
  });

  it('rejects free-text status reasons', () => {
    const status = {
      ...scope,
      state: 'disconnected',
      reason: 'Error: socket closed at ws://...',
      closeCode: 1006,
      lastProbeAt: null,
      at,
    };
    expect(sessionStatusSchema.safeParse(status).success).toBe(false);
  });

  it('reserves zalo_oa and rejects other channel kinds', () => {
    expect(accountScopeSchema.parse({ ...scopeA, kind: 'zalo_oa' }).kind).toBe('zalo_oa');
    expect(accountScopeSchema.safeParse({ ...scopeA, kind: 'facebook' }).success).toBe(false);
  });

  it('requires tenantId on media refs', () => {
    const ref = { ...scope, externalEventId: '7700001', href: photo.href };
    expect(mediaRefSchema.parse(ref)).toEqual(ref);
    expect(mediaRefSchema.safeParse({ ...ref, tenantId: undefined }).success).toBe(false);
  });

  it('keeps FakeChannel out of the root barrel', () => {
    expect('FakeChannel' in shared).toBe(false);
  });
});

describe('send commands and results', () => {
  it('requires a uuid externalMessageId and a send origin', () => {
    expect(sendCommandSchema.parse(command()).externalMessageId).toBe(MSG_ID);
    for (const bad of [
      { externalMessageId: undefined },
      { externalMessageId: 'abc' },
      { origin: 'customer' },
      { origin: 'other_device' },
      { priority: 'urgent' },
      { content: { type: 'text', text: ' \n\t ' } },
      { content: { type: 'text', text: 'x'.repeat(4001) } },
      { channelAccountId: undefined },
    ]) {
      expect(sendCommandSchema.safeParse({ ...command(), ...bad }).success).toBe(false);
    }
  });

  it('sends the text exactly as written, without trimming', () => {
    const text = '   1. Bước một\n2. Bước hai\n';
    expect(sendCommandSchema.parse(command({ content: { type: 'text', text } })).content.text).toBe(
      text,
    );
  });

  it('validates send results', () => {
    const base = { channelAccountId: ACCOUNT_A, externalMessageId: MSG_ID };
    expect(
      sendResultSchema.safeParse({ status: 'failed', ...base, error: 'blocked', retryable: false })
        .success,
    ).toBe(true);
    expect(sendResultSchema.safeParse({ status: 'sent', ...base }).success).toBe(false);
  });
});
