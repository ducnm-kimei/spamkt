import { describe, expect, it } from 'vitest';
import * as shared from '@spamkt/shared';
import { DEFAULT_MEDIA_MAX_BYTES } from '@spamkt/shared';
import type {
  AccountScope,
  InboundEvent,
  InboundMessage,
  MessagingChannel,
  PhoneLookupResult,
  SendCommand,
  SessionState,
} from '@spamkt/shared';
import {
  FakeChannel,
  type FakeChannelOptions,
  type FakeInboundInput,
} from '@spamkt/shared/testing';

const TENANT = '0192f0a0-0000-7000-8000-000000000001';
const OTHER_TENANT = '0192f0a0-0000-7000-8000-000000000002';
const ACCOUNT_A = '0192f0a0-0000-7000-8000-00000000000a';
const ACCOUNT_B = '0192f0a0-0000-7000-8000-00000000000b';
const MSG_ID = '0192f0a0-0000-7000-8000-0000000000f1';
const OTHER_MSG_ID = '0192f0a0-0000-7000-8000-0000000000f2';
const HREF = 'https://cdn.example.test/p.jpg';
const NOW = '2026-01-01T00:00:00.000Z';
const CAP = { maxBytes: 1024 };

const scopeA: AccountScope = {
  tenantId: TENANT,
  channelAccountId: ACCOUNT_A,
  kind: 'zalo_personal',
};
const scopeB: AccountScope = { ...scopeA, channelAccountId: ACCOUNT_B };

describe('FakeChannel phone lookup', () => {
  const request = { tenantId: TENANT, channelAccountId: ACCOUNT_A, phone: '0912345678' };
  const binding = { ...request, phone: '+84912345678' };
  const outcomes: PhoneLookupResult[] = [
    { ...binding, status: 'found', uid: 'u1', globalId: 'g1' },
    { ...binding, status: 'found', uid: 'u1', globalId: null },
    { ...binding, status: 'not_found' },
    { ...binding, status: 'blocked' },
    { ...binding, status: 'rate_limited' },
    { ...binding, status: 'not_connected' },
    { ...binding, status: 'failed', reason: 'provider_error' },
    { ...binding, status: 'failed', reason: 'malformed_result' },
    { ...binding, status: 'failed', reason: 'quota_unavailable' },
    { ...binding, status: 'failed', reason: 'timeout' },
  ];
  it.each(outcomes)('produces the complete tuple for $status', async (result) => {
    const { channel } = await started();
    channel.lookupNext(result);
    await expect(channel.lookup(request)).resolves.toEqual(result);
    expect(channel.lookedUp).toEqual([binding]);
  });

  it('validates before consuming a fixture and rejects foreign scope or phone bindings', async () => {
    const { channel } = await started();
    channel.lookupNext(outcomes[0]!);
    await expect(channel.lookup({ ...request, phone: 'bad' })).rejects.toThrow();
    await expect(channel.lookup({ ...request, tenantId: OTHER_TENANT })).rejects.toThrow();
    expect(channel.lookedUp).toEqual([]);
    await expect(channel.lookup(request)).resolves.toEqual(outcomes[0]);
    channel.lookupNext({
      ...binding,
      status: 'found',
      uid: 'u2',
      globalId: null,
      phone: '+16502530000',
    });
    await expect(channel.lookup(request)).rejects.toThrow(/binding/);
  });

  it('returns not_connected before start and after stop', async () => {
    const channel = new FakeChannel();
    await expect(channel.lookup(request)).resolves.toEqual({ ...binding, status: 'not_connected' });
    await channel.start(scopeA);
    await channel.stop();
    await expect(channel.lookup(request)).resolves.toEqual({ ...binding, status: 'not_connected' });
  });
});

type Common = Omit<InboundMessage, 'direction' | 'origin' | 'externalMessageId'>;

/** A customer message, built as its union variant literal. */
function message(overrides: Partial<Common> = {}): InboundMessage {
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
    msgType: 'webchat',
    ts: null,
    receivedAt: '2026-10-19T03:00:01.000Z',
    quoteMsgId: null,
    text: 'Chào spa',
    attachment: null,
    delivery: 'history', // S3-15a
    ...overrides,
    direction: 'inbound',
    origin: 'customer',
    externalMessageId: null,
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

const messages = (events: InboundEvent[]) => events.filter((e) => e.type === 'message');

// The test double lives only behind `@spamkt/shared/testing`, never in the root barrel.
it('is not exported from the root barrel', () => {
  expect(shared).not.toHaveProperty('FakeChannel');
  expect(Object.keys(shared).filter((name) => /fake/i.test(name))).toEqual([]);
});

describe('FakeChannel lifecycle', () => {
  it('implements MessagingChannel and starts in the configured state', async () => {
    const channel: MessagingChannel = new FakeChannel({ initialState: 'qr_required' });
    expect(channel.status()).toBeNull();
    await channel.start({ ...scopeA, selfUid: 'uid-spa' });
    expect(channel.status()).toMatchObject({ state: 'qr_required', selfUid: 'uid-spa' });
    await channel.stop();
    expect(channel.status()).toBeNull();
  });

  it('refuses another kind, another account or the same account under another tenant', async () => {
    await expect(new FakeChannel({ kind: 'zalo_oa' }).start(scopeA)).rejects.toThrow();
    const { channel } = await started();
    await expect(channel.start(scopeB)).rejects.toThrow();
    await expect(channel.start({ ...scopeA, tenantId: OTHER_TENANT })).rejects.toThrow();
    await expect(channel.send(command())).resolves.toMatchObject({ tenantId: TENANT });
  });

  it('leaves nothing bound when start fails', async () => {
    const bad = 'nope' as SessionState;
    const channel = new FakeChannel({ initialState: bad });
    await expect(channel.start(scopeA)).rejects.toThrow();
    expect(channel.status()).toBeNull();
    await expect(channel.send(command())).rejects.toThrow('not started');
  });

  it('emits disconnected on stop and forgets every per-account state', async () => {
    let now = new Date('2026-10-19T03:00:00.000Z');
    const { channel, events } = await started({ now: () => now });
    channel.addMedia(HREF, { contentType: 'image/jpeg', bytes: new Uint8Array([1]) });
    await channel.send(command());
    channel.failNextSend('blocked');
    const unsubscribe = channel.onEvent(() => {
      throw new Error('listener of A');
    });
    await channel.setState('connected');
    expect(channel.listenerErrors).toHaveLength(1);
    await channel.stop();
    unsubscribe();
    // Errors before stop are forgotten; the one from handling `disconnected` stays visible.
    expect(channel.listenerErrors).toEqual([new Error('listener of A')]);
    expect(events.at(-1)).toMatchObject({ type: 'status', state: 'disconnected' });
    await expect(channel.inject(message())).rejects.toThrow();
    await expect(channel.flushEchoes()).rejects.toThrow();

    // B starts not connected: A's probe must not carry over.
    now = new Date('2026-10-19T04:00:00.000Z');
    const fresh = new FakeChannel({ initialState: 'qr_required', now: () => now });
    await fresh.start(scopeA);
    await fresh.setState('connected');
    await fresh.stop();
    await fresh.start(scopeB);
    expect(fresh.status()).toMatchObject({ channelAccountId: ACCOUNT_B, lastProbeAt: null });

    await channel.start(scopeB);
    expect(channel.sent).toEqual([]);
    await channel.flushEchoes();
    expect(messages(events)).toHaveLength(0);
    const b = { ...command(), channelAccountId: ACCOUNT_B };
    expect(await channel.send(b)).toMatchObject({ status: 'sent' });
    const ref = { tenantId: TENANT, channelAccountId: ACCOUNT_B, externalEventId: '1', href: HREF };
    await expect(channel.downloadMedia(ref, CAP)).rejects.toThrow('no media');
    // A's msgId is forgotten; B's send got the next id.
    await expect(channel.emitCorrelatedEcho(b, 'fake-msg-1')).rejects.toThrow('no successful send');
    await channel.emitCorrelatedEcho(b, 'fake-msg-2');
  });

  it('normalizes its own status events like the real contract', async () => {
    let now = new Date('2026-10-19T03:00:00.000Z');
    const { channel, events } = await started({ now: () => now });
    await channel.setState('disconnected', 'Error: socket closed', 10.5);
    expect(channel.status()).toMatchObject({ reason: 'unknown', closeCode: null });
    await expect(channel.setState('nope' as SessionState)).rejects.toThrow();
    now = new Date('2026-10-19T03:05:00.000Z');
    await channel.setState('taken_over', 'session_taken_over', 3003);
    expect(channel.status()).toMatchObject({
      state: 'taken_over',
      closeCode: 3003,
      lastProbeAt: '2026-10-19T03:00:00.000Z',
      at: '2026-10-19T03:05:00.000Z',
    });
    expect(events.map((e) => e.type)).toEqual(['status', 'status', 'status']);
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
    expect(messages(events)).toHaveLength(2);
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
    await expect(channel.inject(message({ receivedAt: 'yesterday' }))).rejects.toThrow();
  });

  it('rejects inject with the listener error, stops there, and keeps sends isolated', async () => {
    const { channel, events } = await started({ echo: 'before_result' });
    const after: InboundEvent[] = [];
    let fail: Error | null = new Error('XADD failed');
    channel.onEvent(async () => {
      if (fail) throw fail;
    });
    channel.onEvent((event) => {
      after.push(event);
    });
    await expect(channel.inject(message())).rejects.toBe(fail);
    // Listeners before the failing one ran; later ones did not; nothing recorded as isolated.
    expect(messages(events)).toHaveLength(1);
    expect(after).toEqual([]);
    expect(channel.listenerErrors).toEqual([]);
    // send (and its echo) still isolates the same listener.
    expect(await channel.send(command())).toMatchObject({ status: 'sent' });
    expect(channel.listenerErrors).toEqual([fail]);
    expect(after.at(-1)).toMatchObject({ type: 'message', origin: 'other_device' });
    // Re-delivery once the durable write works again.
    fail = null;
    await channel.inject(message());
    expect(after.at(-1)).toMatchObject({ externalEventId: '7700001', origin: 'customer' });
  });

  it('rejects inject when a sync listener throws', async () => {
    const { channel } = await started();
    channel.onEvent(() => {
      throw new Error('sync boom');
    });
    await expect(channel.inject(message())).rejects.toThrow('sync boom');
  });

  it('normalizes gateway input: numeric ids, zca flags and the recall isSelf fallback', async () => {
    const { channel, events } = await started({}, { ...scopeA, selfUid: '900' });
    await channel.inject({ ...message(), externalEventId: 7700003, threadId: 4400001 });
    expect(events.at(-1)).toMatchObject({ externalEventId: '7700003', threadId: '4400001' });
    const recall = {
      type: 'recall',
      tenantId: TENANT,
      channelAccountId: ACCOUNT_A,
      externalEventId: '7700004',
      recalledMsgId: '7700003',
      threadType: 'user',
      threadId: '4400001',
      ts: null,
      receivedAt: NOW,
    } as const;
    await channel.inject({ ...recall, senderUid: '900' });
    expect(events.at(-1)).toMatchObject({ type: 'recall', isSelf: true });
    await channel.inject({ ...recall, senderUid: '4400001' });
    expect(events.at(-1)).toMatchObject({ isSelf: false });
    await channel.inject({ ...recall, senderUid: '900', isSelf: '0' });
    expect(events.at(-1)).toMatchObject({ isSelf: false });
    expect(events.at(-1)).not.toHaveProperty('selfUid');
  });

  it('without a known selfUid: status selfUid null, echo senderUid null, recall isSelf null', async () => {
    const { channel, events } = await started({ echo: 'before_result' });
    expect(channel.status()?.selfUid).toBeNull();
    await channel.send(command());
    expect(events.at(-1)).toMatchObject({ type: 'message', senderUid: null });
    await channel.inject({
      type: 'recall',
      tenantId: TENANT,
      channelAccountId: ACCOUNT_A,
      externalEventId: '7700004',
      recalledMsgId: '7700003',
      threadType: 'user',
      threadId: '4400001',
      senderUid: '900',
      ts: null,
      receivedAt: NOW,
    });
    expect(events.at(-1)).toMatchObject({ type: 'recall', isSelf: null });
  });

  it('an injected status event becomes the session state that status() and send() use', async () => {
    const { channel, events } = await started();
    const status = { ...channel.status(), type: 'status', state: 'taken_over', reason: 'x' };
    await channel.inject(status as FakeInboundInput);
    expect(events.at(-1)).toMatchObject({ type: 'status', state: 'taken_over' });
    expect(channel.status()).toMatchObject({ state: 'taken_over', reason: 'x' });
    expect(channel.status()).not.toHaveProperty('type');
    expect(await channel.send(command())).toMatchObject({ error: 'not_connected' });
    await channel.inject({ ...status, state: 'connected' } as FakeInboundInput);
    expect(await channel.send(command())).toMatchObject({ status: 'sent' });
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

const RAW_ECHO = {
  type: 'message',
  externalEventId: 'fake-msg-1',
  cliMsgId: 'fake-cli-1',
  direction: 'outbound',
  origin: 'other_device',
  externalMessageId: null,
  ts: NOW,
  receivedAt: NOW,
};

describe('FakeChannel sends', () => {
  it('after_result (default): result first, then the raw echo on flushEchoes', async () => {
    const { channel, events } = await started();
    const text = '   1. Bước một\n';
    const result = await channel.send(command({ content: { type: 'text', text } }));
    expect(result).toEqual({
      status: 'sent',
      tenantId: TENANT,
      channelAccountId: ACCOUNT_A,
      externalMessageId: MSG_ID,
      externalEventId: 'fake-msg-1',
      cliMsgId: 'fake-cli-1',
      sentAt: NOW,
    });
    expect(messages(events)).toHaveLength(0);
    await channel.flushEchoes();
    expect(events.at(-1)).toMatchObject({ ...RAW_ECHO, text });
    expect(channel.sent[0]?.content).toEqual({ type: 'text', text });
  });

  it('after_result: a held echo takes ts and receivedAt from the clock at flush time', async () => {
    let now = new Date('2026-10-19T03:00:00.000Z');
    const { channel, events } = await started({ now: () => now });
    expect(await channel.send(command())).toMatchObject({ sentAt: '2026-10-19T03:00:00.000Z' });
    now = new Date('2026-10-19T03:00:07.000Z');
    await channel.flushEchoes();
    expect(events.at(-1)).toMatchObject({
      externalEventId: 'fake-msg-1',
      ts: '2026-10-19T03:00:07.000Z',
      receivedAt: '2026-10-19T03:00:07.000Z',
    });
  });

  it('before_result: the raw echo arrives before send resolves', async () => {
    const { channel, events } = await started({ echo: 'before_result' });
    const pending = channel.send(command());
    expect(events.at(-1)).toMatchObject(RAW_ECHO);
    expect(await pending).toMatchObject({ status: 'sent', externalEventId: 'fake-msg-1' });
  });

  it('derives both provider ids from the counter', async () => {
    const { channel, events } = await started({ echo: 'before_result' });
    await channel.send(command());
    await channel.send(command({ externalMessageId: OTHER_MSG_ID }));
    expect(events.at(-1)).toMatchObject({ externalEventId: 'fake-msg-2', cliMsgId: 'fake-cli-2' });
  });

  it('omitNextMsgId: sent without msgId, the echo still carries it, cliMsgId correlates', async () => {
    const { channel, events } = await started();
    channel.omitNextMsgId();
    expect(await channel.send(command())).toMatchObject({
      status: 'sent',
      externalEventId: null,
      cliMsgId: 'fake-cli-1',
    });
    const next = command({ externalMessageId: OTHER_MSG_ID });
    expect(await channel.send(next)).toMatchObject({ externalEventId: 'fake-msg-2' });
    await channel.flushEchoes();
    expect(messages(events)[0]).toMatchObject(RAW_ECHO);
    // The gateway never received fake-msg-1, so it cannot correlate by it; cliMsgId still works.
    await expect(channel.emitCorrelatedEcho(command(), 'fake-msg-1')).rejects.toThrow();
    await channel.emitCorrelatedEcho(command(), 'fake-cli-1');
    expect(events.at(-1)).toMatchObject({ externalEventId: 'fake-msg-1', origin: 'staff' });
    await channel.emitCorrelatedEcho(next, 'fake-msg-2');
  });

  it('emits a correlated echo only for a successful send and its returned id', async () => {
    const { channel, events } = await started({ echo: 'none' });
    const cmd = command({ origin: 'campaign', priority: 'campaign' });
    channel.failNextSend('temporary');
    await channel.send(command({ externalMessageId: OTHER_MSG_ID }));
    await expect(channel.emitCorrelatedEcho(cmd, 'fake-msg-1')).rejects.toThrow();
    await channel.send(cmd);
    await expect(channel.emitCorrelatedEcho(cmd, '7700001')).rejects.toThrow();
    await expect(channel.emitCorrelatedEcho(command(), 'fake-msg-1')).rejects.toThrow();
    await channel.emitCorrelatedEcho(cmd, 'fake-msg-1');
    expect(messages(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      externalEventId: 'fake-msg-1',
      cliMsgId: 'fake-cli-1',
      origin: 'campaign',
      externalMessageId: MSG_ID,
    });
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

  it('fails sends on demand and while not connected, retryable per the contract', async () => {
    const { channel } = await started({ echo: 'none' });
    channel.failNextSend('blocked', 'invalid_recipient', 'temporary');
    expect(await channel.send(command())).toEqual({
      status: 'failed',
      tenantId: TENANT,
      channelAccountId: ACCOUNT_A,
      externalMessageId: MSG_ID,
      error: 'blocked',
      retryable: false,
    });
    expect(await channel.send(command())).toMatchObject({ retryable: false });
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
});

describe('FakeChannel media', () => {
  const ref = { tenantId: TENANT, channelAccountId: ACCOUNT_A, externalEventId: '1', href: HREF };

  it('serves only registered https media, scoped to tenant and account', async () => {
    const { channel } = await started();
    channel.addMedia(HREF, { contentType: 'image/jpeg', bytes: new Uint8Array([1, 2]) });
    expect(() => channel.addMedia('http://cdn.example.test/p.jpg', {} as never)).toThrow();
    expect(await channel.downloadMedia(ref, CAP)).toEqual({
      contentType: 'image/jpeg',
      bytes: new Uint8Array([1, 2]),
    });
    await expect(channel.downloadMedia({ ...ref, href: `${HREF}?x` }, CAP)).rejects.toThrow();
    await expect(
      channel.downloadMedia({ ...ref, href: 'file:///etc/passwd' }, CAP),
    ).rejects.toThrow();
    await expect(
      channel.downloadMedia({ ...ref, channelAccountId: ACCOUNT_B }, CAP),
    ).rejects.toThrow();
    await expect(channel.downloadMedia({ ...ref, tenantId: OTHER_TENANT }, CAP)).rejects.toThrow();
  });

  it('enforces maxBytes', async () => {
    const { channel } = await started();
    channel.addMedia(HREF, { contentType: 'video/mp4', bytes: new Uint8Array(10) });
    expect((await channel.downloadMedia(ref, { maxBytes: 10 })).bytes).toHaveLength(10);
    await expect(channel.downloadMedia(ref, { maxBytes: 9 })).rejects.toThrow('maxBytes');
    await expect(channel.downloadMedia(ref, { maxBytes: 0 })).rejects.toThrow();
    await expect(channel.downloadMedia(ref, { maxBytes: 1.5 })).rejects.toThrow();
  });

  it('defaults maxBytes to DEFAULT_MEDIA_MAX_BYTES and caps larger values', async () => {
    const { channel } = await started();
    const big = new Uint8Array(DEFAULT_MEDIA_MAX_BYTES + 1);
    channel.addMedia(HREF, { contentType: 'video/mp4', bytes: big });
    await expect(channel.downloadMedia(ref)).rejects.toThrow('maxBytes');
    await expect(channel.downloadMedia(ref, { maxBytes: big.length })).rejects.toThrow('maxBytes');
    channel.addMedia(HREF, { contentType: 'video/mp4', bytes: new Uint8Array(3) });
    expect((await channel.downloadMedia(ref)).bytes).toHaveLength(3);
  });
});

describe('captioned image echo (US-CMP-26)', () => {
  it.each(['before_result', 'after_result'] as const)(
    'echoes a photo carrying the caption (%s)',
    async (echo) => {
      const { channel, events } = await started({ echo });
      await channel.send(
        command({
          content: {
            type: 'image',
            mimeType: 'image/png',
            sizeBytes: 1,
            sha256: 'a'.repeat(64),
            caption: 'Ưu đãi',
          },
        }),
      );
      await channel.flushEchoes();
      expect(events.filter((e) => e.type === 'message')).toEqual([
        expect.objectContaining({ msgType: 'chat.photo', text: 'Ưu đãi' }),
      ]);
    },
  );
});
