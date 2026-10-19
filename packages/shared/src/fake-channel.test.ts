import { describe, expect, it } from 'vitest';
import type {
  AccountScope,
  InboundEvent,
  InboundMessage,
  MessagingChannel,
  SendCommand,
} from '@spamkt/shared';
import { FakeChannel, type FakeChannelOptions } from '@spamkt/shared/testing';

const TENANT = '0192f0a0-0000-7000-8000-000000000001';
const OTHER_TENANT = '0192f0a0-0000-7000-8000-000000000002';
const ACCOUNT_A = '0192f0a0-0000-7000-8000-00000000000a';
const ACCOUNT_B = '0192f0a0-0000-7000-8000-00000000000b';
const MSG_ID = '0192f0a0-0000-7000-8000-0000000000f1';
const HREF = 'https://cdn.example.test/p.jpg';

const scopeA: AccountScope = {
  tenantId: TENANT,
  channelAccountId: ACCOUNT_A,
  kind: 'zalo_personal',
};
const scopeB: AccountScope = { ...scopeA, channelAccountId: ACCOUNT_B };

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

async function started(options: FakeChannelOptions = {}, scope = scopeA) {
  const channel = new FakeChannel(options);
  const events: InboundEvent[] = [];
  channel.onEvent((event) => {
    events.push(event);
  });
  await channel.start(scope);
  return { channel, events };
}

describe('FakeChannel lifecycle', () => {
  it('implements MessagingChannel and starts in the configured state', async () => {
    const channel: MessagingChannel = new FakeChannel({ initialState: 'qr_required' });
    expect(channel.status()).toBeNull();
    await channel.start({ ...scopeA, selfUid: 'uid-spa' });
    expect(channel.status()).toMatchObject({ state: 'qr_required', selfUid: 'uid-spa' });
    await channel.stop();
    expect(channel.status()?.state).toBe('disconnected');
  });

  it('refuses an account of another kind or a second running account', async () => {
    await expect(new FakeChannel({ kind: 'zalo_oa' }).start(scopeA)).rejects.toThrow();
    const { channel } = await started();
    await expect(channel.start(scopeB)).rejects.toThrow();
  });

  it('forgets the account and held echoes on stop, then serves another account', async () => {
    const { channel, events } = await started();
    await channel.send(command());
    await channel.stop();
    await expect(channel.inject(message())).rejects.toThrow();
    await expect(channel.flushEchoes()).rejects.toThrow();
    await channel.start(scopeB);
    await channel.flushEchoes();
    expect(events.filter((e) => e.type === 'message')).toHaveLength(0);
    expect(channel.status()).toMatchObject({ channelAccountId: ACCOUNT_B, state: 'connected' });
  });

  it('validates its own status events like the real contract', async () => {
    let now = new Date('2026-10-19T03:00:00.000Z');
    const { channel, events } = await started({ now: () => now });
    await expect(channel.setState('disconnected', 'Error: socket closed')).rejects.toThrow();
    await expect(channel.setState('disconnected', 'listener_closed', 10.5)).rejects.toThrow();
    now = new Date('2026-10-19T03:05:00.000Z');
    await channel.setState('taken_over', 'session_taken_over', 3003);
    expect(channel.status()).toMatchObject({
      state: 'taken_over',
      closeCode: 3003,
      lastProbeAt: '2026-10-19T03:00:00.000Z',
      at: '2026-10-19T03:05:00.000Z',
    });
    expect(events.map((e) => e.type)).toEqual(['status', 'status']);
  });
});

describe('FakeChannel events', () => {
  it('delivers injected events and stops after unsubscribe', async () => {
    const { channel, events } = await started();
    const extra: InboundEvent[] = [];
    const off = channel.onEvent((event) => {
      extra.push(event);
    });
    await channel.inject(message());
    off();
    await channel.inject(message({ externalEventId: '7700002' }));
    expect(events.filter((e) => e.type === 'message')).toHaveLength(2);
    expect(extra).toHaveLength(1);
  });

  it('awaits async listeners in order', async () => {
    const { channel } = await started();
    const order: string[] = [];
    channel.onEvent(async () => {
      await Promise.resolve();
      order.push('durable');
    });
    await channel.inject(message());
    order.push('after inject');
    expect(order).toEqual(['durable', 'after inject']);
  });

  it('rejects events of another account or tenant and invalid events', async () => {
    const { channel } = await started();
    await expect(channel.inject(message({ channelAccountId: ACCOUNT_B }))).rejects.toThrow();
    await expect(channel.inject(message({ tenantId: OTHER_TENANT }))).rejects.toThrow();
    await expect(channel.inject({ ...message(), ts: 'yesterday' })).rejects.toThrow();
  });

  it('scopes identical Zalo ids by account', async () => {
    const a = await started();
    const b = await started({}, scopeB);
    await a.channel.inject(message());
    await b.channel.inject(message({ channelAccountId: ACCOUNT_B }));
    expect(a.events.at(-1)).toMatchObject({ channelAccountId: ACCOUNT_A, senderUid: '4400001' });
    expect(b.events.at(-1)).toMatchObject({ channelAccountId: ACCOUNT_B, senderUid: '4400001' });
  });
});

describe('FakeChannel sends', () => {
  it('sends with deterministic ids and holds the correlated echo by default', async () => {
    const { channel, events } = await started();
    const text = '   1. Bước một\n';
    const result = await channel.send(command({ content: { type: 'text', text } }));
    expect(result).toEqual({
      status: 'sent',
      channelAccountId: ACCOUNT_A,
      externalMessageId: MSG_ID,
      externalEventId: 'fake-msg-1',
      sentAt: '2026-01-01T00:00:00.000Z',
    });
    expect(events.some((e) => e.type === 'message')).toBe(false);
    await channel.flushEchoes();
    expect(events.at(-1)).toMatchObject({
      externalEventId: 'fake-msg-1',
      direction: 'outbound',
      origin: 'staff',
      externalMessageId: MSG_ID,
      text,
    });
    expect(channel.sent[0]?.content.text).toBe(text);
  });

  it('delivers an uncorrelated echo (provider ids only) before send resolves', async () => {
    const { channel, events } = await started({ echo: 'before_result' });
    const cmd = command({ origin: 'campaign', priority: 'campaign' });
    const pending = channel.send(cmd);
    expect(events.at(-1)).toMatchObject({
      externalEventId: 'fake-msg-1',
      cliMsgId: 'fake-cli-1',
      direction: 'outbound',
      origin: 'other_device',
      externalMessageId: null,
    });
    const result = await pending;
    expect(result).toMatchObject({ status: 'sent', externalEventId: 'fake-msg-1' });
    await channel.emitCorrelatedEcho(cmd, 'fake-msg-1');
    expect(events.at(-1)).toMatchObject({ origin: 'campaign', externalMessageId: MSG_ID });
  });

  it('isolates throwing listeners: send still resolves and the error is reported', async () => {
    const reported: unknown[] = [];
    const { channel, events } = await started({
      echo: 'before_result',
      onListenerError: (error) => reported.push(error),
    });
    channel.onEvent(() => {
      throw new Error('sync boom');
    });
    channel.onEvent(async () => {
      throw new Error('async boom');
    });
    expect(await channel.send(command())).toMatchObject({ status: 'sent' });
    expect(channel.sent).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'message' });
    expect(reported).toHaveLength(2);
    expect(channel.listenerErrors).toEqual(reported);
  });

  it('fails sends on demand and while not connected', async () => {
    const { channel } = await started({ echo: 'none' });
    channel.failNextSend('blocked', 'temporary');
    expect(await channel.send(command())).toMatchObject({ error: 'blocked', retryable: false });
    expect(await channel.send(command())).toMatchObject({ error: 'temporary', retryable: true });
    expect(await channel.send(command())).toMatchObject({ status: 'sent' });
    await channel.setState('disconnected', 'listener_closed', 1006);
    expect(await channel.send(command())).toMatchObject({ error: 'not_connected' });
  });

  it('rejects commands for another account or tenant, or before start', async () => {
    await expect(new FakeChannel().send(command())).rejects.toThrow();
    const { channel } = await started();
    await expect(channel.send(command({ channelAccountId: ACCOUNT_B }))).rejects.toThrow();
    await expect(channel.send(command({ tenantId: OTHER_TENANT }))).rejects.toThrow();
    expect(channel.sent).toHaveLength(0);
  });

  it('serves only registered media, scoped to tenant and account', async () => {
    const { channel } = await started();
    channel.addMedia(HREF, { contentType: 'image/jpeg', bytes: new Uint8Array([1, 2]) });
    const ref = { tenantId: TENANT, channelAccountId: ACCOUNT_A, externalEventId: '1', href: HREF };
    expect(await channel.downloadMedia(ref)).toEqual({
      contentType: 'image/jpeg',
      bytes: new Uint8Array([1, 2]),
    });
    await expect(channel.downloadMedia({ ...ref, href: `${HREF}?x` })).rejects.toThrow();
    await expect(channel.downloadMedia({ ...ref, channelAccountId: ACCOUNT_B })).rejects.toThrow();
    await expect(channel.downloadMedia({ ...ref, tenantId: OTHER_TENANT })).rejects.toThrow();
  });
});
