import type { InboundMessage } from '@spamkt/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_HOLD_MS, EchoCorrelator, type PendingSend } from './origin.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT_A = '0199a000-0000-7000-8000-0000000000a1';
const ACCOUNT_B = '0199a000-0000-7000-8000-0000000000b2';
const SEND_1 = '0199a000-0000-7000-8000-00000000c001';
const SEND_2 = '0199a000-0000-7000-8000-00000000c002';

let clock = 0;
let correlator: EchoCorrelator;

beforeEach(() => {
  clock = 1_760_000_000_000;
  correlator = new EchoCorrelator({ now: () => clock });
});

function msg(id: string, overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    type: 'message',
    tenantId: TENANT,
    channelAccountId: ACCOUNT_A,
    externalEventId: id,
    cliMsgId: null,
    threadType: 'user',
    threadId: 'uid-customer-1',
    senderUid: 'uid-spa',
    senderName: null,
    direction: 'outbound',
    origin: 'other_device',
    externalMessageId: null,
    msgType: 'webchat',
    ts: new Date(clock).toISOString(),
    quoteMsgId: null,
    text: 'synthetic',
    attachment: null,
    ...overrides,
  };
}

const send = (
  externalMessageId = SEND_1,
  channelAccountId = ACCOUNT_A,
  origin: PendingSend['origin'] = 'staff',
): PendingSend => ({
  channelAccountId,
  externalMessageId,
  origin,
});

const origins = (messages: InboundMessage[]) =>
  messages.map((m) => [m.externalEventId, m.origin, m.externalMessageId]);

describe('EchoCorrelator', () => {
  it('echo AFTER msgId: matched to the send immediately', () => {
    correlator.begin(send());
    expect(correlator.complete(send(), { msgId: 'm-1' })).toEqual([]);
    expect(origins(correlator.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
  });

  it('echo BEFORE msgId (spike item 5): held, then matched when the send returns', () => {
    correlator.begin(send(SEND_1, ACCOUNT_A, 'campaign'));
    clock += 1;
    expect(correlator.accept(msg('m-1'))).toEqual([]);
    expect(correlator.heldCount).toBe(1);
    clock += 1;
    expect(
      origins(correlator.complete(send(SEND_1, ACCOUNT_A, 'campaign'), { msgId: 'm-1' })),
    ).toEqual([['m-1', 'campaign', SEND_1]]);
    expect(correlator.heldCount).toBe(0);
  });

  it('a send completing later than the spike 3-second hold is still matched', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('m-1'))).toEqual([]);
    clock += 10_000;
    expect(correlator.sweep()).toEqual([]);
    expect(origins(correlator.complete(send(), { msgId: 'm-1' }))).toEqual([
      ['m-1', 'staff', SEND_1],
    ]);
  });

  it('matches by cliMsgId when the echo carries it', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('m-echo', { cliMsgId: 'cli-1' }))).toEqual([]);
    expect(origins(correlator.complete(send(), { msgId: 'm-other', cliMsgId: 'cli-1' }))).toEqual([
      ['m-echo', 'staff', SEND_1],
    ]);
  });

  it('never matches a msgId against a cliMsgId', () => {
    correlator.complete(send(), { msgId: 'm-1', cliMsgId: 'x-1' });
    expect(origins(correlator.accept(msg('x-1')))).toEqual([['x-1', 'other_device', null]]);
  });

  it('unmatched self message with no send in flight: other_device at once', () => {
    expect(origins(correlator.accept(msg('m-phone')))).toEqual([['m-phone', 'other_device', null]]);
  });

  it('a phone message during an active send is held, then released as other_device', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('m-phone'))).toEqual([]);
    expect(correlator.accept(msg('m-1'))).toEqual([]);
    expect(origins(correlator.complete(send(), { msgId: 'm-1' }))).toEqual([
      ['m-phone', 'other_device', null],
      ['m-1', 'staff', SEND_1],
    ]);
  });

  it('a failed send releases held self messages as other_device', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('m-phone'))).toEqual([]);
    expect(origins(correlator.fail(send()))).toEqual([['m-phone', 'other_device', null]]);
  });

  it('held messages wait while another send of the account is still in flight', () => {
    correlator.begin(send(SEND_1));
    correlator.begin(send(SEND_2));
    expect(correlator.accept(msg('m-2'))).toEqual([]);
    expect(correlator.complete(send(SEND_1), { msgId: 'm-1' })).toEqual([]);
    expect(origins(correlator.complete(send(SEND_2), { msgId: 'm-2' }))).toEqual([
      ['m-2', 'staff', SEND_2],
    ]);
  });

  it('repeated echoes of the same send (live + backfill) keep the same origin', () => {
    correlator.begin(send());
    correlator.complete(send(), { msgId: 'm-1' });
    expect(origins(correlator.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
    clock += 60_000;
    expect(origins(correlator.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
  });

  it('inbound customer messages pass through untouched, even during a send', () => {
    correlator.begin(send());
    const inbound = msg('m-cust', {
      direction: 'inbound',
      origin: 'customer',
      senderUid: 'uid-customer-1',
    });
    expect(correlator.accept(inbound)).toEqual([inbound]);
  });

  describe('TTL expiry with the injected clock', () => {
    it('a held echo is released as other_device once the hold expires', () => {
      correlator.begin(send());
      expect(correlator.accept(msg('m-1'))).toEqual([]);
      clock += DEFAULT_HOLD_MS - 1;
      expect(correlator.sweep()).toEqual([]);
      clock += 1;
      expect(origins(correlator.sweep())).toEqual([['m-1', 'other_device', null]]);
    });

    it('a hung send stops holding new self messages after the hold time', () => {
      correlator.begin(send());
      clock += DEFAULT_HOLD_MS;
      expect(origins(correlator.accept(msg('m-phone')))).toEqual([
        ['m-phone', 'other_device', null],
      ]);
    });

    it('a returned msgId is forgotten after its TTL', () => {
      const short = new EchoCorrelator({ now: () => clock, sentTtlMs: 1_000 });
      short.complete(send(), { msgId: 'm-1' });
      clock += 999;
      expect(origins(short.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
      clock += 1;
      expect(origins(short.accept(msg('m-1')))).toEqual([['m-1', 'other_device', null]]);
    });
  });

  describe('bounded memory', () => {
    it('evicts the oldest returned id beyond maxEntries', () => {
      const small = new EchoCorrelator({ now: () => clock, maxEntries: 2 });
      small.complete(send(SEND_1), { msgId: 'm-1' });
      small.complete(send(SEND_2), { msgId: 'm-2' });
      small.complete(send(SEND_2), { msgId: 'm-3' });
      expect(origins(small.accept(msg('m-1')))).toEqual([['m-1', 'other_device', null]]);
      expect(origins(small.accept(msg('m-3')))).toEqual([['m-3', 'staff', SEND_2]]);
    });

    it('emits the oldest held message instead of dropping it when the hold table is full', () => {
      const small = new EchoCorrelator({ now: () => clock, maxEntries: 2 });
      small.begin(send());
      expect(small.accept(msg('h-1'))).toEqual([]);
      expect(small.accept(msg('h-2'))).toEqual([]);
      expect(origins(small.accept(msg('h-3')))).toEqual([['h-1', 'other_device', null]]);
      expect(small.heldCount).toBe(2);
    });
  });

  describe('account isolation', () => {
    it('identical Zalo ids under another account never match', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A));
      correlator.complete(send(SEND_1, ACCOUNT_A), { msgId: 'm-1' });
      expect(origins(correlator.accept(msg('m-1', { channelAccountId: ACCOUNT_B })))).toEqual([
        ['m-1', 'other_device', null],
      ]);
      expect(origins(correlator.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
    });

    it('a send in flight on one account does not hold self messages of another', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A));
      expect(origins(correlator.accept(msg('m-b', { channelAccountId: ACCOUNT_B })))).toEqual([
        ['m-b', 'other_device', null],
      ]);
      expect(correlator.accept(msg('m-a'))).toEqual([]);
    });

    it('completing a send of account B does not release account A holds', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A));
      correlator.begin(send(SEND_2, ACCOUNT_B));
      expect(correlator.accept(msg('m-1'))).toEqual([]);
      expect(correlator.complete(send(SEND_2, ACCOUNT_B), { msgId: 'm-1' })).toEqual([]);
      expect(origins(correlator.complete(send(SEND_1, ACCOUNT_A), { msgId: 'm-1' }))).toEqual([
        ['m-1', 'staff', SEND_1],
      ]);
    });
  });
});
