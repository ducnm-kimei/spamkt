// S3-16b; US-INB-14/15; brainstorm §3.2; CLAUDE.md invariant 4: the pure waiting-mark rules
// (nextSla). Fixed clock strings, threshold 15 minutes unless the case says otherwise.
import { describe, expect, it } from 'vitest';
import {
  nextSla,
  type SlaContext,
  type SlaFacts,
  type SlaMessage,
  type SlaState,
} from '../../src/modules/chat/sla/sla-state.js';

const NOW = '2026-11-11T10:00:00.000000Z';
const MARK = '2026-11-11T09:50:00.000000Z'; // the current waiting mark
const BEFORE = '2026-11-11T09:45:00.000000Z'; // earlier than the mark
const AFTER = '2026-11-11T09:55:00.000000Z'; // later than the mark
const NEXT = '2026-11-11T09:56:00.000000Z'; // a customer message after the reply
const OLD = '2026-11-11T09:00:00.000000Z'; // an hour ago: beyond any 15-minute threshold
const RECENT = '2026-11-11T09:58:00.000000Z'; // two minutes ago

const state = (awaitingSince: string | null, notifiedSince: string | null = null): SlaState => ({
  awaitingSince,
  notifiedSince,
});
const msg = (
  sentAt: string,
  origin: SlaMessage['origin'],
  delivery: SlaMessage['delivery'] = 'live',
): SlaMessage => ({ sentAt, origin, delivery });
const facts = (replyAfter = false, nextCustomerAfter: string | null = null): SlaFacts => ({
  replyAfter,
  nextCustomerAfter,
});
const ctx = (slaMinutes: number | null = 15): SlaContext => ({ slaMinutes, now: NOW });

describe('nextSla', () => {
  // prettier-ignore
  it.each<[string, SlaState, SlaMessage, SlaFacts, SlaContext, SlaState, boolean]>([
    ['1 customer, no mark, no later reply: mark = t', state(null), msg(AFTER, 'customer'), facts(), ctx(), state(AFTER), true],
    ['2 customer, no mark, a later reply: unchanged', state(null), msg(AFTER, 'customer'), facts(true), ctx(), state(null), false],
    ['3 customer after the mark: unchanged', state(MARK), msg(AFTER, 'customer'), facts(), ctx(), state(MARK), false],
    ['3b customer at the mark: unchanged', state(MARK), msg(MARK, 'customer'), facts(), ctx(), state(MARK), false],
    ['4 customer before the mark, no reply between: mark = t', state(MARK), msg(BEFORE, 'customer'), facts(), ctx(), state(BEFORE), true],
    ['4b same, the mark already notified: notified moves too', state(MARK, MARK), msg(BEFORE, 'customer'), facts(), ctx(), state(BEFORE, BEFORE), false],
    ['4c same, notified for an older wait: not notified now', state(MARK, OLD), msg(BEFORE, 'customer'), facts(), ctx(), state(BEFORE, OLD), true],
    ['5 customer before the mark, a reply between: unchanged', state(MARK), msg(BEFORE, 'customer'), facts(true), ctx(), state(MARK), false],
    ['7 staff with a later customer message: mark = that', state(MARK), msg(AFTER, 'staff'), facts(false, NEXT), ctx(), state(NEXT), true],
    ['7b same, SLA off: mark set, no job', state(MARK), msg(AFTER, 'staff'), facts(false, NEXT), ctx(null), state(NEXT), false],
    ['8 staff before the mark (late old reply): unchanged', state(MARK), msg(BEFORE, 'staff'), facts(), ctx(), state(MARK), false],
    ['9 campaign: unchanged', state(MARK), msg(AFTER, 'campaign'), facts(false, NEXT), ctx(), state(MARK), false],
    ['9b campaign without a mark: unchanged', state(null), msg(AFTER, 'campaign'), facts(), ctx(), state(null), false],
    ['10 staff without a mark: unchanged', state(null), msg(AFTER, 'staff'), facts(), ctx(), state(null), false],
    ['10b other_device without a mark: unchanged', state(null), msg(AFTER, 'other_device'), facts(), ctx(), state(null), false],
    ['11 history beyond the threshold: mark = t, notified = t', state(null), msg(OLD, 'customer', 'history'), facts(), ctx(), state(OLD, OLD), false],
    ['11b history within the threshold: mark = t, job', state(null), msg(RECENT, 'customer', 'history'), facts(), ctx(), state(RECENT), true],
    ['11c live beyond the threshold: still a job', state(null), msg(OLD, 'customer'), facts(), ctx(), state(OLD), true],
    ['11d history exactly at now - threshold: notified', state(null), msg(BEFORE, 'customer', 'history'), facts(), ctx(), state(BEFORE, BEFORE), false],
    ['11e history beyond a 240-minute threshold is within it', state(null), msg(OLD, 'customer', 'history'), facts(), ctx(240), state(OLD), true],
    ['12 SLA off: mark = t, no job', state(null), msg(AFTER, 'customer'), facts(), ctx(null), state(AFTER), false],
    ['12b SLA off, history: mark = t, no job', state(null), msg(OLD, 'customer', 'history'), facts(), ctx(null), state(OLD), false],
  ])('%s', (_name, from, message, known, context, next, schedule) => {
    const decision = nextSla(from, message, known, context);
    expect(decision.next).toEqual(next);
    expect(decision.schedule).toBe(schedule);
    if (message.origin === 'customer' || message.origin === 'campaign')
      expect(decision.response).toBeNull();
  });

  it.each(['staff', 'other_device'] as const)(
    '6/9 %s at or after the mark: one response, mark cleared',
    (origin) => {
      const answered = nextSla(state(MARK, MARK), msg(AFTER, origin), facts(), ctx());
      expect(answered).toEqual({
        next: { awaitingSince: null, notifiedSince: MARK },
        response: { inboundAt: MARK, respondedAt: AFTER },
        schedule: false,
      });
      // A reply at the very mark is a 0-second response.
      const instant = nextSla(state(MARK), msg(MARK, origin), facts(), ctx());
      expect(instant.response).toEqual({ inboundAt: MARK, respondedAt: MARK });
      expect(instant.next.awaitingSince).toBeNull();
      expect(instant.schedule).toBe(false);
    },
  );

  // Review #694 (1): a catch-up reply moving the mark to a customer message already beyond the
  // threshold marks it notified and schedules nothing; a live reply still schedules.
  it.each(['staff', 'other_device'] as const)(
    '7c %s catch-up reply, next customer message beyond the threshold: notified, no job',
    (origin) => {
      const [mark, reply, next] = [
        '2026-11-11T09:00:00.000000Z',
        '2026-11-11T09:10:00.000000Z',
        '2026-11-11T09:20:00.000000Z',
      ];
      const history = msg(reply, origin, 'history');
      const caughtUp = nextSla(state(mark), history, facts(false, next), ctx());
      expect(caughtUp).toEqual({
        next: state(next, next),
        response: { inboundAt: mark, respondedAt: reply },
        schedule: false,
      });
      const live = nextSla(state(mark), msg(reply, origin), facts(false, next), ctx());
      expect(live.next).toEqual(state(next));
      expect(live.schedule).toBe(true);
      // Within the threshold (09:56 vs now 10:00, 15 minutes): a catch-up reply still schedules.
      const recent = nextSla(state(MARK), msg(AFTER, origin, 'history'), facts(false, NEXT), ctx());
      expect(recent).toMatchObject({ next: state(NEXT), schedule: true });
      // SLA off: the mark moves, nothing notified, no job.
      const off = nextSla(state(mark), history, facts(false, next), ctx(null));
      expect(off).toMatchObject({ next: state(next), schedule: false });
    },
  );

  it('13 keeps the input strings (microseconds) as they are', () => {
    const micro = '2026-11-11T09:59:59.123456Z';
    expect(nextSla(state(null), msg(micro, 'customer'), facts(), ctx()).next.awaitingSince).toBe(
      micro,
    );
    const nextMicro = '2026-11-11T09:59:59.654321Z';
    const reply = nextSla(state(MARK), msg(AFTER, 'staff'), facts(false, nextMicro), ctx());
    expect(reply.next.awaitingSince).toBe(nextMicro);
    expect(reply.response).toEqual({ inboundAt: MARK, respondedAt: AFTER });
    const earlier = msg('2026-11-11T09:40:59.123456Z', 'customer');
    const late = nextSla(state(MARK, MARK), earlier, facts(), ctx());
    expect(late.next).toEqual({
      awaitingSince: '2026-11-11T09:40:59.123456Z',
      notifiedSince: '2026-11-11T09:40:59.123456Z',
    });
  });

  it('13b compares below the millisecond (same millisecond, before the mark)', () => {
    const mark = '2026-11-11T09:59:59.123456Z';
    const sameMs = '2026-11-11T09:59:59.123000Z';
    // A staff message 456 µs before the mark is an old reply: no response (its responded_at
    // would precede inbound_at, which the table's CHECK refuses).
    const reply = nextSla(state(mark), msg(sameMs, 'staff'), facts(), ctx());
    expect(reply).toEqual({ next: state(mark), response: null, schedule: false });
    // A customer message 456 µs before the mark moves the mark back.
    expect(nextSla(state(mark), msg(sameMs, 'customer'), facts(), ctx()).next).toEqual(
      state(sameMs),
    );
    // 1 µs after the mark answers it.
    const after = '2026-11-11T09:59:59.123457Z';
    expect(nextSla(state(mark), msg(after, 'staff'), facts(), ctx()).response).toEqual({
      inboundAt: mark,
      respondedAt: after,
    });
  });

  it('never mutates the state it is given', () => {
    const from = Object.freeze(state(MARK, MARK));
    nextSla(from, msg(BEFORE, 'customer'), facts(), ctx());
    nextSla(from, msg(AFTER, 'staff'), facts(false, NEXT), ctx());
    expect(from).toEqual(state(MARK, MARK));
  });
});
