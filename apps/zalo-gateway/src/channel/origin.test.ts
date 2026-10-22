import { inboundEventSchema, inboundMessageSchema, type InboundMessage } from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HOLD_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  EchoCorrelator,
  type Correlated,
  type PendingSend,
} from './origin.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT_A = '0199a000-0000-7000-8000-0000000000a1';
const ACCOUNT_B = '0199a000-0000-7000-8000-0000000000b2';
const SEND_1 = '0199a000-0000-7000-8000-00000000c001';
const SEND_2 = '0199a000-0000-7000-8000-00000000c002';

let clock = 0;
let correlator: EchoCorrelator;

beforeEach(() => {
  clock = 1_760_000_000_000;
  correlator = new EchoCorrelator({ monotonicNow: () => clock });
});

// Parsed, so every fixture is a valid variant of the discriminated union.
function msg(id: string, overrides: Record<string, unknown> = {}): InboundMessage {
  return inboundMessageSchema.parse({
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
    receivedAt: new Date(clock).toISOString(),
    quoteMsgId: null,
    text: 'synthetic',
    attachment: null,
    ...overrides,
  });
}

const send = (
  externalMessageId = SEND_1,
  channelAccountId = ACCOUNT_A,
  origin: PendingSend['origin'] = 'staff',
  threadId = 'uid-customer-1',
  threadType: PendingSend['threadType'] = 'user',
): PendingSend => ({
  channelAccountId,
  threadType,
  threadId,
  externalMessageId,
  origin,
});

const ids = (messages: InboundMessage[]) =>
  messages.map((m) => [m.externalEventId, m.origin, m.externalMessageId]);
/** Every emitting method returns `{ message, context }`; these assertions read the message. */
const origins = (out: Correlated<unknown>[]) => ids(out.map((o) => o.message));

describe('EchoCorrelator', () => {
  it('echo AFTER msgId: matched to the send immediately', () => {
    correlator.begin(send());
    expect(correlator.complete(send(), { externalEventId: 'm-1' })).toEqual([]);
    expect(origins(correlator.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
  });

  it('echo BEFORE msgId (spike item 5): held, then matched when the send returns', () => {
    correlator.begin(send(SEND_1, ACCOUNT_A, 'campaign'));
    clock += 1;
    expect(correlator.accept(msg('m-1'))).toEqual([]);
    expect(correlator.heldCount).toBe(1);
    clock += 1;
    expect(
      origins(correlator.complete(send(SEND_1, ACCOUNT_A, 'campaign'), { externalEventId: 'm-1' })),
    ).toEqual([['m-1', 'campaign', SEND_1]]);
    expect(correlator.heldCount).toBe(0);
  });

  it('a send completing later than the spike 3-second hold is still matched', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('m-1'))).toEqual([]);
    clock += 10_000;
    expect(correlator.sweep()).toEqual([]);
    expect(origins(correlator.complete(send(), { externalEventId: 'm-1' }))).toEqual([
      ['m-1', 'staff', SEND_1],
    ]);
  });

  it('falls back to cliMsgId only when the send returned no msgId', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('m-echo', { cliMsgId: 'cli-1' }))).toEqual([]);
    expect(
      origins(correlator.complete(send(), { externalEventId: null, cliMsgId: 'cli-1' })),
    ).toEqual([['m-echo', 'staff', SEND_1]]);
  });

  describe('a result with both msgId and cliMsgId keeps both keys (owner 3(a)(iii))', () => {
    it('an echo whose msgId differs from the returned one still matches by cliMsgId', () => {
      correlator.begin(send());
      expect(correlator.accept(msg('m-echo', { cliMsgId: 'cli-1' }))).toEqual([]);
      expect(
        origins(correlator.complete(send(), { externalEventId: 'm-1', cliMsgId: 'cli-1' })),
      ).toEqual([['m-echo', 'staff', SEND_1]]);
      // One send, one echo: the returned msgId was consumed with it; the echo's msgId stays ours.
      expect(origins(correlator.accept(msg('m-1')))).toEqual([['m-1', 'other_device', null]]);
      expect(origins(correlator.accept(msg('m-echo')))).toEqual([['m-echo', 'staff', SEND_1]]);
    });

    it('a msgId match consumes the cliMsgId key; replays of that msgId stay ours', () => {
      correlator.begin(send());
      correlator.complete(send(), { externalEventId: 'm-1', cliMsgId: 'cli-1' });
      expect(origins(correlator.accept(msg('m-1', { cliMsgId: 'cli-1' })))).toEqual([
        ['m-1', 'staff', SEND_1],
      ]);
      expect(origins(correlator.accept(msg('m-other', { cliMsgId: 'cli-1' })))).toEqual([
        ['m-other', 'other_device', null],
      ]);
      expect(origins(correlator.accept(msg('m-1', { cliMsgId: 'cli-1' })))).toEqual([
        ['m-1', 'staff', SEND_1],
      ]);
    });
  });

  it("the cliMsgId fallback is scoped to the send's thread", () => {
    correlator.begin(send());
    correlator.complete(send(), { externalEventId: null, cliMsgId: 'cli-1' });
    const other = msg('m-other', { cliMsgId: 'cli-1', threadId: 'uid-customer-2' });
    expect(origins(correlator.accept(other))).toEqual([['m-other', 'other_device', null]]);
    expect(origins(correlator.accept(msg('m-echo', { cliMsgId: 'cli-1' })))).toEqual([
      ['m-echo', 'staff', SEND_1],
    ]);
  });

  it('a cliMsgId entry is consumed by its first match; that msgId stays ours on replay', () => {
    correlator.begin(send());
    correlator.complete(send(), { externalEventId: null, cliMsgId: 'cli-1' });
    expect(origins(correlator.accept(msg('m-echo', { cliMsgId: 'cli-1' })))).toEqual([
      ['m-echo', 'staff', SEND_1],
    ]);
    expect(origins(correlator.accept(msg('m-second', { cliMsgId: 'cli-1' })))).toEqual([
      ['m-second', 'other_device', null],
    ]);
    // A catch-up replay of the same echo (same msgId) is still attributed to our send.
    expect(origins(correlator.accept(msg('m-echo', { cliMsgId: 'cli-1' })))).toEqual([
      ['m-echo', 'staff', SEND_1],
    ]);
  });

  it('keeps arrival order within a thread: a matched echo waits behind an earlier held one', () => {
    correlator.begin(send(SEND_1));
    correlator.begin(send(SEND_2));
    expect(correlator.accept(msg('h-phone'))).toEqual([]);
    expect(correlator.complete(send(SEND_1), { externalEventId: 'm-1' })).toEqual([]);
    // m-1 matches SEND_1 at once, but h-phone (same thread) arrived first and is still held.
    expect(correlator.accept(msg('m-1'))).toEqual([]);
    // Another thread is not blocked.
    const other = msg('m-other', { threadId: 'uid-customer-2' });
    expect(origins(correlator.accept(other))).toEqual([['m-other', 'other_device', null]]);
    expect(origins(correlator.complete(send(SEND_2), { externalEventId: 'm-2' }))).toEqual([
      ['h-phone', 'other_device', null],
      ['m-1', 'staff', SEND_1],
    ]);
  });

  it('a send in flight to another thread does not hold self messages of this thread', () => {
    correlator.begin(send(SEND_1, ACCOUNT_A, 'campaign', 'uid-customer-2'));
    expect(origins(correlator.accept(msg('m-phone')))).toEqual([['m-phone', 'other_device', null]]);
    expect(correlator.accept(msg('m-1', { threadId: 'uid-customer-2' }))).toEqual([]);
  });

  it('drain() releases every held message unmatched, e.g. before shutdown', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('h-1'))).toEqual([]);
    expect(correlator.accept(msg('h-2'))).toEqual([]);
    expect(origins(correlator.drain())).toEqual([
      ['h-1', 'other_device', null],
      ['h-2', 'other_device', null],
    ]);
    expect(correlator.heldCount).toBe(0);
    expect(origins(correlator.complete(send(), { externalEventId: 'h-1' }))).toEqual([]);
  });

  it('never matches a msgId against a cliMsgId', () => {
    correlator.complete(send(), { externalEventId: 'm-1', cliMsgId: 'x-1' });
    expect(origins(correlator.accept(msg('x-1')))).toEqual([['x-1', 'other_device', null]]);
  });

  it('unmatched self message with no send in flight: other_device at once', () => {
    expect(origins(correlator.accept(msg('m-phone')))).toEqual([['m-phone', 'other_device', null]]);
  });

  it('a phone message during an active send is held, then released as other_device', () => {
    correlator.begin(send());
    expect(correlator.accept(msg('m-phone'))).toEqual([]);
    expect(correlator.accept(msg('m-1'))).toEqual([]);
    expect(origins(correlator.complete(send(), { externalEventId: 'm-1' }))).toEqual([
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
    expect(correlator.complete(send(SEND_1), { externalEventId: 'm-1' })).toEqual([]);
    expect(origins(correlator.complete(send(SEND_2), { externalEventId: 'm-2' }))).toEqual([
      ['m-2', 'staff', SEND_2],
    ]);
  });

  it('repeated echoes of the same send (live + backfill) keep the same origin', () => {
    correlator.begin(send());
    correlator.complete(send(), { externalEventId: 'm-1' });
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
    expect(correlator.accept(inbound)).toEqual([{ message: inbound, context: undefined }]);
  });

  describe('TTL expiry with the injected clock', () => {
    it('a held echo is released as other_device once its send times out', () => {
      correlator.begin(send());
      expect(correlator.accept(msg('m-1'))).toEqual([]);
      clock += DEFAULT_SEND_TIMEOUT_MS - 1;
      expect(correlator.sweep()).toEqual([]);
      clock += 1;
      expect(origins(correlator.sweep())).toEqual([['m-1', 'other_device', null]]);
    });

    it('a hung send stops holding new self messages after the send timeout', () => {
      correlator.begin(send());
      clock += DEFAULT_SEND_TIMEOUT_MS;
      expect(origins(correlator.accept(msg('m-phone')))).toEqual([
        ['m-phone', 'other_device', null],
      ]);
    });

    it('a send slower than 60 s still correlates its echo (either order)', () => {
      correlator.begin(send(SEND_1));
      clock += 1_000;
      expect(correlator.accept(msg('m-1'))).toEqual([]);
      clock += 69_000;
      expect(correlator.sweep()).toEqual([]);
      expect(origins(correlator.complete(send(SEND_1), { externalEventId: 'm-1' }))).toEqual([
        ['m-1', 'staff', SEND_1],
      ]);
      // Echo arriving after 65 s while the send is still in flight is held, not other_device.
      correlator.begin(send(SEND_2));
      clock += 65_000;
      expect(correlator.accept(msg('m-2'))).toEqual([]);
      clock += 5_000;
      expect(origins(correlator.complete(send(SEND_2), { externalEventId: 'm-2' }))).toEqual([
        ['m-2', 'staff', SEND_2],
      ]);
    });

    it('the pending-send TTL follows sendTimeoutMs, not holdMs (holdMs is raised to it)', () => {
      const slow = new EchoCorrelator({
        monotonicNow: () => clock,
        sendTimeoutMs: 300_000,
        holdMs: 10_000,
      });
      slow.begin(send());
      expect(slow.accept(msg('m-1'))).toEqual([]);
      clock += 299_999;
      expect(slow.sweep()).toEqual([]);
      expect(origins(slow.complete(send(), { externalEventId: 'm-1' }))).toEqual([
        ['m-1', 'staff', SEND_1],
      ]);
    });

    it('holdMs caps a held message even while new sends to its thread keep starting', () => {
      correlator.begin(send(SEND_1));
      expect(correlator.accept(msg('m-phone'))).toEqual([]);
      clock += DEFAULT_SEND_TIMEOUT_MS - 1;
      correlator.begin(send(SEND_2));
      clock += DEFAULT_HOLD_MS - DEFAULT_SEND_TIMEOUT_MS;
      expect(correlator.sweep()).toEqual([]);
      clock += 1;
      expect(origins(correlator.sweep())).toEqual([['m-phone', 'other_device', null]]);
    });

    it('a returned msgId is forgotten after its TTL', () => {
      const short = new EchoCorrelator({ monotonicNow: () => clock, sentTtlMs: 1_000 });
      short.complete(send(), { externalEventId: 'm-1' });
      clock += 999;
      expect(origins(short.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
      clock += 1;
      expect(origins(short.accept(msg('m-1')))).toEqual([['m-1', 'other_device', null]]);
    });
  });

  describe('monotonic clock', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('a wall-clock step (NTP) neither expires nor freezes entries', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(clock);
      correlator.begin(send());
      expect(correlator.accept(msg('m-1'))).toEqual([]);
      vi.setSystemTime(clock + 3_600_000); // wall clock jumps forward 1 h
      expect(correlator.sweep()).toEqual([]);
      expect(origins(correlator.complete(send(), { externalEventId: 'm-1' }))).toEqual([
        ['m-1', 'staff', SEND_1],
      ]);
      correlator.begin(send(SEND_2));
      expect(correlator.accept(msg('m-phone'))).toEqual([]);
      vi.setSystemTime(clock - 3_600_000); // and back 1 h: expiry still follows the monotonic clock
      clock += DEFAULT_SEND_TIMEOUT_MS;
      expect(origins(correlator.sweep())).toEqual([['m-phone', 'other_device', null]]);
    });

    it('defaults to performance.now(), not Date.now()', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const real = new EchoCorrelator();
      real.begin(send());
      expect(real.accept(msg('m-1'))).toEqual([]);
      vi.setSystemTime(Date.now() + 24 * 3_600_000);
      expect(real.sweep()).toEqual([]);
      expect(real.heldCount).toBe(1);
    });
  });

  describe('drain and overflow never downgrade a matchable echo', () => {
    it('drain() matches a held echo whose send already returned (blocked behind another)', () => {
      correlator.begin(send(SEND_1));
      correlator.begin(send(SEND_2));
      expect(correlator.accept(msg('m-1'))).toEqual([]);
      expect(correlator.complete(send(SEND_2), { externalEventId: 'm-2' })).toEqual([]);
      expect(correlator.accept(msg('m-2'))).toEqual([]);
      expect(origins(correlator.drain())).toEqual([
        ['m-1', 'other_device', null],
        ['m-2', 'staff', SEND_2],
      ]);
    });

    it('hold-table overflow emits the oldest held echo matched when it can be', () => {
      const small = new EchoCorrelator({ monotonicNow: () => clock, maxEntries: 2 });
      small.begin(send(SEND_1));
      small.begin(send(SEND_2));
      expect(small.accept(msg('h-1'))).toEqual([]);
      small.complete(send(SEND_2), { externalEventId: 'm-2' });
      expect(small.accept(msg('m-2'))).toEqual([]);
      expect(origins(small.accept(msg('h-3')))).toEqual([['h-1', 'other_device', null]]);
      expect(origins(small.accept(msg('h-4')))).toEqual([['m-2', 'staff', SEND_2]]);
    });
  });

  describe('thread identity includes threadType', () => {
    it('a send in flight to group G does not hold self messages of user thread G', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A, 'staff', 'same-id', 'group'));
      const user = msg('m-user', { threadId: 'same-id', threadType: 'user' });
      expect(origins(correlator.accept(user))).toEqual([['m-user', 'other_device', null]]);
      const group = msg('m-group', { threadId: 'same-id', threadType: 'group' });
      expect(correlator.accept(group)).toEqual([]);
    });

    it('a cliMsgId fallback stored for a group send is not consumed in the same-id user thread', () => {
      const groupSend = send(SEND_1, ACCOUNT_A, 'staff', 'same-id', 'group');
      correlator.begin(groupSend);
      correlator.complete(groupSend, { externalEventId: null, cliMsgId: 'cli-1' });
      const user = msg('m-user', { threadId: 'same-id', threadType: 'user', cliMsgId: 'cli-1' });
      expect(origins(correlator.accept(user))).toEqual([['m-user', 'other_device', null]]);
      const group = msg('m-group', { threadId: 'same-id', threadType: 'group', cliMsgId: 'cli-1' });
      expect(origins(correlator.accept(group))).toEqual([['m-group', 'staff', SEND_1]]);
    });

    it('arrival-order queueing is per (threadType, threadId)', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A, 'staff', 'same-id', 'group'));
      correlator.begin(send(SEND_2, ACCOUNT_A, 'staff', 'same-id', 'user'));
      expect(
        correlator.accept(msg('h-group', { threadId: 'same-id', threadType: 'group' })),
      ).toEqual([]);
      correlator.complete(send(SEND_2, ACCOUNT_A, 'staff', 'same-id', 'user'), {
        externalEventId: 'm-user',
      });
      const user = msg('m-user', { threadId: 'same-id', threadType: 'user' });
      expect(origins(correlator.accept(user))).toEqual([['m-user', 'staff', SEND_2]]);
    });
  });

  describe('bounded memory', () => {
    it('evicts the oldest returned id beyond maxEntries', () => {
      const small = new EchoCorrelator({ monotonicNow: () => clock, maxEntries: 2 });
      small.complete(send(SEND_1), { externalEventId: 'm-1' });
      small.complete(send(SEND_2), { externalEventId: 'm-2' });
      small.complete(send(SEND_2), { externalEventId: 'm-3' });
      expect(origins(small.accept(msg('m-1')))).toEqual([['m-1', 'other_device', null]]);
      expect(origins(small.accept(msg('m-3')))).toEqual([['m-3', 'staff', SEND_2]]);
    });

    it('emits the oldest held message instead of dropping it when the hold table is full', () => {
      const small = new EchoCorrelator({ monotonicNow: () => clock, maxEntries: 2 });
      small.begin(send());
      expect(small.accept(msg('h-1'))).toEqual([]);
      expect(small.accept(msg('h-2'))).toEqual([]);
      expect(origins(small.accept(msg('h-3')))).toEqual([['h-1', 'other_device', null]]);
      expect(small.heldCount).toBe(2);
    });
  });

  describe('contract: origin and externalMessageId agree', () => {
    it('every event the correlator emits passes inboundEventSchema', () => {
      const emitted: InboundMessage[] = [];
      const collect = (out: Correlated<undefined>[]) => emitted.push(...out.map((o) => o.message));
      const small = new EchoCorrelator({ monotonicNow: () => clock, maxEntries: 2 });

      // Echo after msgId (staff), echo before msgId (campaign), unrelated cliMsgId.
      small.begin(send(SEND_1));
      collect(small.complete(send(SEND_1), { externalEventId: 'm-after' }));
      collect(small.accept(msg('m-after')));
      small.begin(send(SEND_2, ACCOUNT_A, 'campaign'));
      collect(small.accept(msg('m-before')));
      collect(small.accept(msg('m-cli', { cliMsgId: 'cli-1' })));
      collect(small.complete(send(SEND_2, ACCOUNT_A, 'campaign'), { externalEventId: 'm-before' }));
      // Phone message, failed send, hold overflow, hold expiry, other account, inbound customer.
      collect(small.accept(msg('m-phone')));
      small.begin(send(SEND_1));
      collect(small.accept(msg('h-1')));
      collect(small.fail(send(SEND_1)));
      small.begin(send(SEND_2));
      collect(small.accept(msg('h-2')));
      collect(small.accept(msg('h-3')));
      collect(small.accept(msg('h-4')));
      clock += DEFAULT_HOLD_MS;
      collect(small.sweep());
      collect(small.accept(msg('m-after', { channelAccountId: ACCOUNT_B })));
      collect(
        small.accept(
          msg('m-cust', { direction: 'inbound', origin: 'customer', senderUid: 'uid-customer-1' }),
        ),
      );

      expect(emitted.map((m) => m.externalEventId).sort()).toEqual(
        [
          'h-1',
          'h-2',
          'h-3',
          'h-4',
          'm-after',
          'm-after',
          'm-before',
          'm-cli',
          'm-cust',
          'm-phone',
        ].sort(),
      );
      for (const event of emitted) {
        expect(inboundEventSchema.safeParse(event).success).toBe(true);
        const ours = event.origin === 'staff' || event.origin === 'campaign';
        expect(ours).toBe(event.externalMessageId !== null);
      }
      expect(ids(emitted.filter((m) => m.externalMessageId !== null))).toEqual([
        ['m-after', 'staff', SEND_1],
        ['m-before', 'campaign', SEND_2],
      ]);
    });

    it('a provisional origin from the caller is overwritten together with its id', () => {
      const stale = msg('m-1', { origin: 'staff', externalMessageId: SEND_2 });
      expect(origins(correlator.accept(stale))).toEqual([['m-1', 'other_device', null]]);
      correlator.complete(send(), { externalEventId: 'm-1' });
      const parsed = inboundEventSchema.parse(correlator.accept(msg('m-1'))[0]?.message);
      expect(parsed).toMatchObject({ origin: 'staff', externalMessageId: SEND_1 });
    });
  });

  describe('account isolation', () => {
    it('identical Zalo ids under another account never match', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A));
      correlator.complete(send(SEND_1, ACCOUNT_A), { externalEventId: 'm-1' });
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
      expect(correlator.complete(send(SEND_2, ACCOUNT_B), { externalEventId: 'm-1' })).toEqual([]);
      expect(
        origins(correlator.complete(send(SEND_1, ACCOUNT_A), { externalEventId: 'm-1' })),
      ).toEqual([['m-1', 'staff', SEND_1]]);
    });
  });

  describe('constructor options are validated (owner 3(a)(ii))', () => {
    const bad = [Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 1.5];
    for (const name of ['sendTimeoutMs', 'holdMs', 'sentTtlMs', 'maxEntries'] as const) {
      it.each(bad)(`${name} = %s throws at construction`, (value) => {
        expect(() => new EchoCorrelator({ [name]: value })).toThrow(RangeError);
      });
    }

    it('accepts positive integers and the defaults', () => {
      expect(() => new EchoCorrelator()).not.toThrow();
      expect(
        () => new EchoCorrelator({ sendTimeoutMs: 1, holdMs: 1, sentTtlMs: 1, maxEntries: 1 }),
      ).not.toThrow();
    });
  });

  describe('complete() uses the send recorded at begin() (owner 3(a)(iv))', () => {
    it('a mismatched thread/origin passed to complete() does not change the correlation', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A, 'campaign'));
      expect(correlator.accept(msg('m-1', { cliMsgId: 'cli-1' }))).toEqual([]);
      const wrong = send(SEND_1, ACCOUNT_A, 'staff', 'uid-customer-2', 'group');
      expect(
        origins(correlator.complete(wrong, { externalEventId: null, cliMsgId: 'cli-1' })),
      ).toEqual([['m-1', 'campaign', SEND_1]]);
    });

    it('after the begin() entry expired, the passed send is the fallback', () => {
      correlator.begin(send(SEND_1, ACCOUNT_A, 'campaign'));
      clock += DEFAULT_SEND_TIMEOUT_MS;
      correlator.sweep();
      correlator.complete(send(SEND_1, ACCOUNT_A, 'staff'), { externalEventId: 'm-1' });
      expect(origins(correlator.accept(msg('m-1')))).toEqual([['m-1', 'staff', SEND_1]]);
    });
  });

  describe('begin() keeps identity fields only (owner 3(a)(v))', () => {
    it('stored entries never hold message text, quote or tenant content', () => {
      const command = {
        ...send(),
        tenantId: TENANT,
        text: 'secret customer text',
        quoteMsgId: 'q-1',
        attachment: { url: 'https://example.invalid/a.jpg' },
      };
      correlator.begin(command);
      correlator.begin({ ...command, externalMessageId: SEND_2 });
      correlator.complete({ ...command, externalMessageId: SEND_2 }, { externalEventId: 'm-2' });
      const inFlight = [...correlator['inFlight'].values()];
      expect(inFlight).toHaveLength(1);
      for (const entry of inFlight) {
        expect(Object.keys(entry).sort()).toEqual(
          [
            'at',
            'channelAccountId',
            'externalMessageId',
            'origin',
            'threadId',
            'threadType',
          ].sort(),
        );
      }
      expect(JSON.stringify([...correlator['sent'].values()])).not.toMatch(/secret|q-1|example/);
    });
  });

  describe('opaque context (S0-10g6b)', () => {
    // A raw-stream ref stands in for the ingress context; identity is by reference.
    type Ref = { raw: string };
    let typed: EchoCorrelator<Ref>;
    beforeEach(() => {
      typed = new EchoCorrelator<Ref>({ monotonicNow: () => clock, maxEntries: 2 });
    });
    const ref = (raw: string): Ref => ({ raw });
    const pairs = (out: Correlated<Ref>[]) =>
      out.map((o) => [o.message.externalEventId, o.message.origin, o.context.raw]);

    it('a customer message passes through with its own context object', () => {
      typed.begin(send());
      const r = ref('1-0');
      const out = typed.accept(msg('c-1', { direction: 'inbound', origin: 'customer' }), r);
      expect(out).toHaveLength(1);
      expect(out[0]?.context).toBe(r);
      expect(typed.heldCount).toBe(0);
    });

    it('matched (echo after msgId) and unmatched paths return the context once', () => {
      typed.begin(send());
      expect(typed.complete(send(), { externalEventId: 'm-1' })).toEqual([]);
      const r1 = ref('1-0');
      const [matched] = typed.accept(msg('m-1'), r1);
      expect(matched?.context).toBe(r1);
      expect(matched?.message.origin).toBe('staff');
      const r2 = ref('2-0');
      const [other] = typed.accept(msg('m-2'), r2);
      expect(other?.context).toBe(r2);
      expect(other?.message.origin).toBe('other_device');
    });

    it('held echo: the changed message keeps its context on complete and on fail', () => {
      typed.begin(send(SEND_1));
      const r1 = ref('1-0');
      expect(typed.accept(msg('m-1'), r1)).toEqual([]);
      const done = typed.complete(send(SEND_1), { externalEventId: 'm-1' });
      expect(pairs(done)).toEqual([['m-1', 'staff', '1-0']]);
      expect(done[0]?.context).toBe(r1);
      expect(done[0]?.message.externalMessageId).toBe(SEND_1);

      typed.begin(send(SEND_2));
      const r2 = ref('2-0');
      expect(typed.accept(msg('m-2'), r2)).toEqual([]);
      const failed = typed.fail(send(SEND_2));
      expect(pairs(failed)).toEqual([['m-2', 'other_device', '2-0']]);
      expect(failed[0]?.context).toBe(r2);
      expect(typed.heldCount).toBe(0);
    });

    it('timeout via sweep and via the next accept return each context once', () => {
      typed.begin(send());
      typed.accept(msg('m-1'), ref('1-0'));
      clock += DEFAULT_HOLD_MS;
      expect(pairs(typed.sweep())).toEqual([['m-1', 'other_device', '1-0']]);
      expect(typed.sweep()).toEqual([]);

      typed.begin(send(SEND_2));
      typed.accept(msg('m-2'), ref('2-0'));
      clock += DEFAULT_HOLD_MS;
      const out = typed.accept(
        msg('c-1', { direction: 'inbound', origin: 'customer' }),
        ref('3-0'),
      );
      expect(out.map((o) => o.context.raw)).toEqual(['2-0', '3-0']);
      expect(typed.drain()).toEqual([]);
    });

    it('overflow emits the oldest held message with its own context', () => {
      typed.begin(send());
      typed.accept(msg('m-1'), ref('1-0'));
      typed.accept(msg('m-2'), ref('2-0'));
      const out = typed.accept(msg('m-3'), ref('3-0'));
      expect(pairs(out)).toEqual([['m-1', 'other_device', '1-0']]);
      expect(typed.heldCount).toBe(2);
      expect(pairs(typed.drain())).toEqual([
        ['m-2', 'other_device', '2-0'],
        ['m-3', 'other_device', '3-0'],
      ]);
    });

    it('duplicate identities keep distinct contexts in arrival order', () => {
      typed.begin(send());
      const a = ref('1-0');
      const b = ref('2-0');
      typed.accept(msg('m-1'), a);
      typed.accept(msg('m-1'), b);
      const out = typed.complete(send(), { externalEventId: 'm-1' });
      expect(out.map((o) => o.context)).toEqual([a, b]);
      expect(out[0]?.context).toBe(a);
      expect(out[1]?.context).toBe(b);
      expect(out.map((o) => o.message.origin)).toEqual(['staff', 'staff']);
    });

    it('reordered emissions keep the right context per message', () => {
      // Thread 1 holds behind SEND_1; thread 2 holds behind SEND_2; SEND_2 returns first.
      typed.begin(send(SEND_1, ACCOUNT_A, 'staff', 'uid-1'));
      typed.begin(send(SEND_2, ACCOUNT_A, 'staff', 'uid-2'));
      typed.accept(msg('m-1', { threadId: 'uid-1' }), ref('1-0'));
      typed.accept(msg('m-2', { threadId: 'uid-2' }), ref('2-0'));
      const first = typed.complete(send(SEND_2, ACCOUNT_A, 'staff', 'uid-2'), {
        externalEventId: 'm-2',
      });
      expect(pairs(first)).toEqual([['m-2', 'staff', '2-0']]);
      const second = typed.complete(send(SEND_1, ACCOUNT_A, 'staff', 'uid-1'), {
        externalEventId: 'm-1',
      });
      expect(pairs(second)).toEqual([['m-1', 'staff', '1-0']]);
    });

    it('drain returns every held context exactly once, matched where it can', () => {
      typed.begin(send());
      typed.accept(msg('m-1'), ref('1-0'));
      typed.complete(send(SEND_2), { externalEventId: 'm-2' });
      typed.accept(msg('m-2'), ref('2-0'));
      expect(pairs(typed.drain())).toEqual([
        ['m-1', 'other_device', '1-0'],
        ['m-2', 'staff', '2-0'],
      ]);
      expect(typed.drain()).toEqual([]);
      expect(typed.heldCount).toBe(0);
    });

    it('context never appears in the emitted message or its serialized event', () => {
      typed.begin(send());
      typed.complete(send(), { externalEventId: 'm-1' });
      const secret = { raw: '9-0', marker: 'context-only' } as Ref;
      const [out] = typed.accept(msg('m-1'), secret);
      expect(out?.context).toBe(secret);
      expect(Object.keys(out ?? {}).sort()).toEqual(['context', 'message']);
      expect(out?.message).not.toHaveProperty('context');
      expect(JSON.stringify(out?.message)).not.toContain('context-only');
      expect(inboundEventSchema.safeParse(out?.message).success).toBe(true);
    });

    it('the default correlator emits the same envelope shape with an undefined context', () => {
      correlator.begin(send());
      expect(correlator.accept(msg('m-1'))).toEqual([]);
      const out = correlator.complete(send(), { externalEventId: 'm-1' });
      expect(out).toHaveLength(1);
      expect(Object.keys(out[0] ?? {}).sort()).toEqual(['context', 'message']);
      expect(out[0]?.context).toBeUndefined();
      expect(origins(out)).toEqual([['m-1', 'staff', SEND_1]]);
    });

    it('a caller generic over the context compiles without casts', () => {
      // The shape ingress will have: its own context type parameter, passed straight through.
      class Relay<T> {
        readonly correlator = new EchoCorrelator<T>({ monotonicNow: () => clock });
        take(message: InboundMessage, context: T): Correlated<T>[] {
          return this.correlator.accept(message, context);
        }
        flush(): Correlated<T>[] {
          return this.correlator.drain();
        }
      }
      const relay = new Relay<Ref>();
      relay.correlator.begin(send());
      const r = ref('1-0');
      expect(relay.take(msg('m-1'), r)).toEqual([]);
      const [out] = relay.flush();
      expect(out?.context).toBe(r);
    });

    it('types: the default correlator takes no context, a typed one requires it', () => {
      const check = () => {
        // @ts-expect-error a context-free correlator has no context argument
        correlator.accept(msg('m-1'), ref('1-0'));
        // @ts-expect-error a typed correlator needs the context of each message
        typed.accept(msg('m-1'));
      };
      expect(check).toBeTypeOf('function');
    });
  });
});
