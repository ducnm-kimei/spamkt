import { describe, expect, it } from 'vitest';
import {
  FakeChannel,
  SESSION_STATES,
  accountScopeSchema,
  inboundEventSchema,
  sendCommandSchema,
  sendResultSchema,
  sessionStatusSchema,
  type AccountScope,
  type InboundEvent,
  type InboundMessage,
  type MessagingChannel,
  type SendCommand,
} from '@spamkt/shared';

const TENANT = '0192f0a0-0000-7000-8000-000000000001';
const OTHER_TENANT = '0192f0a0-0000-7000-8000-000000000002';
const ACCOUNT_A = '0192f0a0-0000-7000-8000-00000000000a';
const ACCOUNT_B = '0192f0a0-0000-7000-8000-00000000000b';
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

async function started(options: ConstructorParameters<typeof FakeChannel>[0] = {}) {
  const channel = new FakeChannel(options);
  const events: InboundEvent[] = [];
  channel.onEvent((event) => events.push(event));
  await channel.start(scopeA);
  return { channel, events };
}

describe('messaging schemas', () => {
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

  it.each<[string, Record<string, unknown>]>([
    ['a missing channelAccountId', { channelAccountId: undefined }],
    ['a non-uuid tenantId', { tenantId: 'tenant-1' }],
    ['a numeric Zalo id', { senderUid: 4400001 }],
    ['an empty externalEventId', { externalEventId: ' ' }],
    ['a timestamp with offset', { ts: '2026-10-19T10:00:00+07:00' }],
    ['an unknown origin', { origin: 'crm' }],
    ['an empty msgType', { msgType: '' }],
    ['an extra field', { cookie: 'secret' }],
  ])('rejects a message with %s', (_label, overrides) => {
    expect(inboundEventSchema.safeParse({ ...message(), ...overrides }).success).toBe(false);
  });

  it('accepts recall and status events', () => {
    const at = '2026-10-19T03:00:00.000Z';
    const scope = { tenantId: TENANT, channelAccountId: ACCOUNT_A };
    expect(
      inboundEventSchema.parse({
        type: 'recall',
        ...scope,
        externalEventId: '7700009',
        recalledMsgId: '7700001',
        threadType: 'user',
        threadId: '4400001',
        senderUid: '4400001',
        ts: at,
      }).type,
    ).toBe('recall');
    for (const state of SESSION_STATES) {
      const status = { ...scope, state, reason: null, closeCode: null, lastProbeAt: null, at };
      expect(sessionStatusSchema.parse(status).state).toBe(state);
    }
    expect(
      sessionStatusSchema.safeParse({
        ...scope,
        state: 'starting',
        reason: null,
        closeCode: null,
        lastProbeAt: null,
        at,
      }).success,
    ).toBe(false);
  });

  it('rejects free-text status reasons', () => {
    const status = {
      tenantId: TENANT,
      channelAccountId: ACCOUNT_A,
      state: 'disconnected',
      reason: 'Error: socket closed at ws://...',
      closeCode: 1006,
      lastProbeAt: null,
      at: '2026-10-19T03:00:00.000Z',
    };
    expect(sessionStatusSchema.safeParse(status).success).toBe(false);
  });

  it('reserves zalo_oa and rejects other channel kinds', () => {
    expect(accountScopeSchema.parse({ ...scopeA, kind: 'zalo_oa' }).kind).toBe('zalo_oa');
    expect(accountScopeSchema.safeParse({ ...scopeA, kind: 'facebook' }).success).toBe(false);
  });

  it('requires send commands to carry a uuid externalMessageId and a send origin', () => {
    expect(sendCommandSchema.parse(command()).externalMessageId).toBe(MSG_ID);
    for (const bad of [
      { externalMessageId: undefined },
      { externalMessageId: 'abc' },
      { origin: 'customer' },
      { origin: 'other_device' },
      { priority: 'urgent' },
      { content: { type: 'text', text: '   ' } },
      { channelAccountId: undefined },
    ]) {
      expect(sendCommandSchema.safeParse({ ...command(), ...bad }).success).toBe(false);
    }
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

describe('FakeChannel', () => {
  it('implements MessagingChannel and starts in the configured state', async () => {
    const channel: MessagingChannel = new FakeChannel({ initialState: 'qr_required' });
    expect(channel.status()).toBeNull();
    await channel.start(scopeA);
    expect(channel.status()).toMatchObject({ state: 'qr_required', channelAccountId: ACCOUNT_A });
    await channel.stop();
    expect(channel.status()?.state).toBe('disconnected');
  });

  it('refuses an account of another kind or a second account', async () => {
    await expect(new FakeChannel({ kind: 'zalo_oa' }).start(scopeA)).rejects.toThrow();
    const { channel } = await started();
    await expect(channel.start({ ...scopeA, channelAccountId: ACCOUNT_B })).rejects.toThrow();
  });

  it('delivers injected events synchronously and stops after unsubscribe', async () => {
    const { channel, events } = await started();
    const extra: InboundEvent[] = [];
    const off = channel.onEvent((event) => extra.push(event));
    channel.inject(message());
    off();
    channel.inject(message({ externalEventId: '7700002' }));
    expect(events.filter((e) => e.type === 'message')).toHaveLength(2);
    expect(extra).toHaveLength(1);
  });

  it('rejects events of another account or tenant and invalid events', async () => {
    const { channel } = await started();
    expect(() => channel.inject(message({ channelAccountId: ACCOUNT_B }))).toThrow();
    expect(() => channel.inject(message({ tenantId: OTHER_TENANT }))).toThrow();
    expect(() => channel.inject({ ...message(), ts: 'yesterday' })).toThrow();
  });

  it('emits status events, keeping the last probe across a disconnect', async () => {
    let now = new Date('2026-10-19T03:00:00.000Z');
    const { channel, events } = await started({ now: () => now });
    now = new Date('2026-10-19T03:05:00.000Z');
    channel.setState('taken_over', 'session_taken_over', 3003);
    expect(channel.status()).toMatchObject({
      state: 'taken_over',
      closeCode: 3003,
      lastProbeAt: '2026-10-19T03:00:00.000Z',
      at: '2026-10-19T03:05:00.000Z',
    });
    expect(events.map((e) => e.type)).toEqual(['status', 'status']);
  });

  it('sends with deterministic ids and echoes after the result by default', async () => {
    const { channel, events } = await started();
    const result = await channel.send(command());
    expect(result).toEqual({
      status: 'sent',
      channelAccountId: ACCOUNT_A,
      externalMessageId: MSG_ID,
      externalEventId: 'fake-msg-1',
      sentAt: '2026-01-01T00:00:00.000Z',
    });
    expect(events.some((e) => e.type === 'message')).toBe(false);
    channel.flushEchoes();
    expect(events.at(-1)).toMatchObject({
      externalEventId: 'fake-msg-1',
      direction: 'outbound',
      origin: 'staff',
      externalMessageId: MSG_ID,
    });
    expect(channel.sent).toHaveLength(1);
  });

  it('can deliver the echo before send resolves', async () => {
    const { channel, events } = await started({ echo: 'before_result' });
    const pending = channel.send(command({ origin: 'campaign', priority: 'campaign' }));
    expect(events.at(-1)).toMatchObject({ origin: 'campaign', externalMessageId: MSG_ID });
    expect(await pending).toMatchObject({ status: 'sent', externalEventId: 'fake-msg-1' });
  });

  it('fails sends on demand and while not connected', async () => {
    const { channel } = await started({ echo: 'none' });
    channel.failNextSend('blocked', 'temporary');
    expect(await channel.send(command())).toMatchObject({ error: 'blocked', retryable: false });
    expect(await channel.send(command())).toMatchObject({ error: 'temporary', retryable: true });
    expect(await channel.send(command())).toMatchObject({ status: 'sent' });
    channel.setState('disconnected', 'listener_closed', 1006);
    expect(await channel.send(command())).toMatchObject({ error: 'not_connected' });
  });

  it('rejects commands for another account or before start', async () => {
    await expect(new FakeChannel().send(command())).rejects.toThrow();
    const { channel } = await started();
    await expect(channel.send(command({ channelAccountId: ACCOUNT_B }))).rejects.toThrow();
    await expect(channel.send(command({ tenantId: OTHER_TENANT }))).rejects.toThrow();
    expect(channel.sent).toHaveLength(0);
  });

  it('scopes identical Zalo ids by account', async () => {
    const a = await started();
    const b = new FakeChannel();
    const bEvents: InboundEvent[] = [];
    b.onEvent((event) => bEvents.push(event));
    await b.start({ ...scopeA, channelAccountId: ACCOUNT_B });
    a.channel.inject(message());
    b.inject(message({ channelAccountId: ACCOUNT_B }));
    expect(a.events.at(-1)).toMatchObject({ channelAccountId: ACCOUNT_A, senderUid: '4400001' });
    expect(bEvents.at(-1)).toMatchObject({ channelAccountId: ACCOUNT_B, senderUid: '4400001' });
  });

  it('serves only registered media, scoped to the account', async () => {
    const { channel } = await started();
    channel.addMedia(photo.href, { contentType: 'image/jpeg', bytes: new Uint8Array([1, 2]) });
    const ref = { channelAccountId: ACCOUNT_A, externalEventId: '7700001', href: photo.href };
    expect(await channel.downloadMedia(ref)).toEqual({
      contentType: 'image/jpeg',
      bytes: new Uint8Array([1, 2]),
    });
    await expect(channel.downloadMedia({ ...ref, href: photo.thumb })).rejects.toThrow();
    await expect(channel.downloadMedia({ ...ref, channelAccountId: ACCOUNT_B })).rejects.toThrow();
  });
});
