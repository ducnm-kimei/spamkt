import { describe, expect, it } from 'vitest';
import { decideAutoPause } from './campaign-auto-pause.ts';
import {
  CAMPAIGN_SKIP_REASONS,
  DAY_MS,
  HOUR_MS,
  WINDOW_CLOSED_RETRY_MS,
  decideRecipient,
  effectiveRules,
  isInSendWindow,
  nextWindowStart,
} from './campaign-rules.ts';

const Z = (d: number, h: number, m = 0): number => Date.UTC(2026, 10, d, h, m);
const RULES = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};
const NOW = Z(10, 4); // 11:00 VN
const base = {
  now: NOW,
  rules: RULES,
  merged: false,
  hasThread: true,
  optedOut: false,
  conversationStatuses: [] as string[],
  lastContactAt: null as number | null,
  queuedAtTimes: [] as number[],
};

describe('send window', () => {
  it('boundaries', () => {
    expect(isInSendWindow(Z(10, 0, 59), '08:00', '20:00')).toBe(false);
    expect(isInSendWindow(Z(10, 1), '08:00', '20:00')).toBe(true);
    expect(isInSendWindow(Z(10, 12, 59), '08:00', '20:00')).toBe(true);
    expect(isInSendWindow(Z(10, 13), '08:00', '20:00')).toBe(false);
    expect(isInSendWindow(Z(10, 2), '20:00', '08:00')).toBe(false);
  });
  it('custom window 09:00-18:00', () => {
    expect(isInSendWindow(Z(10, 1, 59), '09:00', '18:00')).toBe(false);
    expect(isInSendWindow(Z(10, 2), '09:00', '18:00')).toBe(true);
    expect(isInSendWindow(Z(10, 10, 59), '09:00', '18:00')).toBe(true);
    expect(isInSendWindow(Z(10, 11), '09:00', '18:00')).toBe(false);
  });
  it('nextWindowStart uses local day', () => {
    expect(nextWindowStart(Z(10, 17, 30), '08:00')).toBe(Z(11, 1));
    expect(nextWindowStart(Z(10, 23, 59), '08:00')).toBe(Z(11, 1));
    expect(nextWindowStart(Z(11, 0), '08:00')).toBe(Z(11, 1));
    expect(nextWindowStart(Z(10, 13), '08:00')).toBe(Z(11, 1));
    expect(nextWindowStart(Z(10, 0, 59), '08:00')).toBe(Z(10, 1));
  });
  it('effectiveRules is tighter', () => {
    const snap = { ...RULES, sendWindowEnd: '18:00', maxPerCustomer7d: 1, autoPauseErrorPct: 5 };
    const cur = { ...RULES, sendWindowStart: '09:00' };
    expect(effectiveRules(snap, cur)).toEqual({
      sendWindowStart: '09:00',
      sendWindowEnd: '18:00',
      maxPerCustomer7d: 1,
      autoPauseErrorPct: 5,
    });
    expect(effectiveRules(null, cur)).toEqual(cur);
  });
  it('empty intersection defers window_closed', () => {
    const rules = { ...RULES, sendWindowStart: '18:00', sendWindowEnd: '09:00' };
    expect(decideRecipient({ ...base, rules })).toEqual({
      action: 'defer',
      until: NOW + WINDOW_CLOSED_RETRY_MS,
      reason: 'window_closed',
    });
  });
});

describe('decideRecipient', () => {
  it('clean -> send', () => expect(decideRecipient(base)).toEqual({ action: 'send' }));
  it('frequency cap', () => {
    const q = (n: number) => Array.from({ length: n }, (_, i) => NOW - DAY_MS - i);
    expect(decideRecipient({ ...base, queuedAtTimes: q(0) }).action).toBe('send');
    expect(decideRecipient({ ...base, queuedAtTimes: q(1) }).action).toBe('send');
    expect(decideRecipient({ ...base, queuedAtTimes: q(2) })).toEqual({
      action: 'skip',
      reason: 'frequency_cap',
    });
    expect(
      decideRecipient({ ...base, queuedAtTimes: [NOW - 7 * DAY_MS, NOW - 2 * DAY_MS] }).action,
    ).toBe('skip');
    expect(
      decideRecipient({ ...base, queuedAtTimes: [NOW - 7 * DAY_MS - 1, NOW - 2 * DAY_MS] }).action,
    ).toBe('send');
    expect(
      decideRecipient({
        ...base,
        rules: { ...RULES, maxPerCustomer7d: 1 },
        queuedAtTimes: [NOW - DAY_MS],
      }).action,
    ).toBe('skip');
  });
  it('recent contact', () => {
    const r = (t: number | null) => decideRecipient({ ...base, lastContactAt: t });
    expect(r(NOW - DAY_MS + 60_000).action).toBe('skip');
    expect(r(NOW - DAY_MS)).toEqual({ action: 'skip', reason: 'recent_contact' });
    expect(r(NOW - DAY_MS - 60_000).action).toBe('send');
    expect(r(null).action).toBe('send');
  });
  it('conversation statuses', () => {
    const r = (s: string[]) => decideRecipient({ ...base, conversationStatuses: s }).action;
    expect(r(['new'])).toBe('skip');
    expect(r(['open'])).toBe('skip');
    expect(r(['done', 'new'])).toBe('skip');
    expect(r(['waiting'])).toBe('send');
    expect(r(['done'])).toBe('send');
    expect(r([])).toBe('send');
  });
  it('campaign options lift only their own protection', () => {
    const off = {
      messageFirst: false,
      includeOpenConversations: false,
      includeRecentContacts: false,
      lookupUnknown: false,
    };
    const busy = { ...base, conversationStatuses: ['open'], lastContactAt: NOW };
    const r = (input: Parameters<typeof decideRecipient>[0]) => {
      const d = decideRecipient(input);
      return d.action === 'skip' ? d.reason : d.action;
    };
    expect(r({ ...busy, options: off })).toBe('open_conversation');
    expect(r({ ...busy, options: { ...off, includeOpenConversations: true } })).toBe(
      'recent_contact',
    );
    expect(
      r({ ...busy, options: { ...off, includeRecentContacts: true, lookupUnknown: false } }),
    ).toBe('open_conversation');
    const all = {
      messageFirst: true,
      includeOpenConversations: true,
      includeRecentContacts: true,
      lookupUnknown: false,
    };
    expect(r({ ...busy, options: all })).toBe('send');
    // Never lifted: no way to reach them, opt-out, the weekly cap, the window.
    expect(r({ ...busy, options: all, hasThread: false })).toBe('no_thread');
    expect(r({ ...busy, options: all, optedOut: true })).toBe('opted_out');
    expect(r({ ...busy, options: all, queuedAtTimes: [NOW, NOW] })).toBe('frequency_cap');
    expect(r({ ...busy, options: all, now: Z(10, 17, 30) })).toBe('defer');
  });
  it('priority order', () => {
    const all = {
      ...base,
      merged: true,
      hasThread: false,
      optedOut: true,
      conversationStatuses: ['open'],
      lastContactAt: NOW,
      queuedAtTimes: [NOW, NOW],
    };
    const reasons: string[] = [];
    let cur: typeof all = all;
    for (const [k, v] of [
      ['merged', false],
      ['hasThread', true],
      ['optedOut', false],
      ['conversationStatuses', []],
      ['lastContactAt', null],
    ] as const) {
      const d = decideRecipient(cur);
      reasons.push(d.action === 'skip' ? d.reason : d.action);
      cur = { ...cur, [k]: v } as typeof all;
    }
    reasons.push((decideRecipient(cur) as { reason: string }).reason);
    expect(reasons).toEqual([
      'merged',
      'no_thread',
      'opted_out',
      'open_conversation',
      'recent_contact',
      'frequency_cap',
    ]);
  });
  it('outside window defers to next start', () => {
    expect(decideRecipient({ ...base, now: Z(10, 17, 30) })).toEqual({
      action: 'defer',
      until: Z(11, 1),
      reason: 'outside_window',
    });
  });
  it('unfriended quota', () => {
    const hourly = (n: number) => Array.from({ length: n }, (_, i) => NOW - 30 * 60_000 + i * 1000);
    const u = (recentSendsMs: number[], extra = {}) =>
      decideRecipient({
        ...base,
        quota: { friend: false, recentSendsMs, perHour: 3, perDay: 25, ...extra },
      });
    expect(u(hourly(2)).action).toBe('send');
    expect(u(hourly(3))).toEqual({
      action: 'defer',
      until: hourly(3)[0]! + HOUR_MS,
      reason: 'unfriended_quota',
    });
    expect(u(hourly(10), { perHour: 10 }).action).toBe('defer');
    expect(u([NOW - HOUR_MS, NOW - HOUR_MS - 1, NOW - HOUR_MS - 2]).action).toBe('send');
    const day = Array.from({ length: 25 }, (_, i) => NOW - 2 * HOUR_MS - (25 - i) * 1000);
    expect(u(day)).toEqual({
      action: 'defer',
      until: day[0]! + DAY_MS,
      reason: 'unfriended_quota',
    });
    const both = [...day, ...hourly(3)].sort((a, b) => a - b);
    const d = u(both) as { until: number };
    expect(d.until).toBe(Math.max(hourly(3)[0]! + HOUR_MS, both[both.length - 25]! + DAY_MS));
  });
  it('a stranger waits 5 minutes after the last one, a friend only for the 139th of the hour', () => {
    const q = (friend: boolean, recentSendsMs: number[]) =>
      decideRecipient({ ...base, quota: { friend, recentSendsMs } });
    const GAP = 5 * 60_000;
    expect(q(false, [])).toEqual({ action: 'send' });
    expect(q(false, [NOW - 1000])).toEqual({
      action: 'defer',
      until: NOW - 1000 + GAP,
      reason: 'unfriended_quota',
    });
    expect(q(false, [NOW - GAP])).toEqual({ action: 'send' });
    expect(q(true, [NOW - 1000])).toEqual({ action: 'send' });
    const sends = (n: number) => Array.from({ length: n }, (_, i) => NOW - 30 * 60_000 + i * 3000);
    expect(q(true, sends(137))).toEqual({ action: 'send' });
    expect(q(true, sends(138))).toEqual({
      action: 'defer',
      until: NOW - 30 * 60_000 + HOUR_MS,
      reason: 'friend_quota',
    });
  });
});

describe('decideAutoPause', () => {
  type Result = 'sent' | 'failed' | 'unknown';
  const mk = (failed: number, total: number) =>
    Array.from({ length: total }, (_, i): Result => (i < failed ? 'failed' : 'sent'));
  /** Newest first: `failed` failed, then `unknown` unknown, the rest of `total` sent. */
  const mix = (failed: number, unknown: number, total: number) =>
    Array.from({ length: total }, (_, i): Result => {
      if (i < failed) return 'failed';
      return i < failed + unknown ? 'unknown' : 'sent';
    });
  const p = (results: Result[], thresholdPct = 10, channelDown = false, tenantSuspended = false) =>
    decideAutoPause({ results, thresholdPct, channelDown, tenantSuspended });
  it('needs 10 results', () => {
    expect(p(mk(9, 9))).toEqual({ pause: false });
    expect(p(mk(1, 10))).toEqual({ pause: false });
    expect(p(mk(2, 10))).toEqual({ pause: true, reason: 'error_rate' });
    expect(p([])).toEqual({ pause: false });
  });
  it('only newest 20 count', () => {
    expect(p([...mk(2, 20).slice(0, 2), ...mk(0, 18), ...mk(5, 5)])).toEqual({ pause: false });
  });
  it('threshold 5', () => {
    expect(p(mk(1, 20), 5)).toEqual({ pause: false });
    expect(p(mk(2, 20), 5)).toEqual({ pause: true, reason: 'error_rate' });
  });
  const paused = { pause: true, reason: 'error_rate' };
  const kept = { pause: false };
  it.each([
    ['1 unknown of 10', mix(0, 1, 10), kept],
    ['2 unknown of 10', mix(0, 2, 10), paused],
    ['2 unknown of 20', mix(0, 2, 20), kept],
    ['3 unknown of 20', mix(0, 3, 20), paused],
    ['1 failed + 2 unknown of 20', mix(1, 2, 20), paused],
    ['9 unknown of 9', mix(0, 9, 9), kept],
    ['unknown older than the newest 20', [...mix(0, 0, 20), ...mix(0, 5, 5)], kept],
  ])('counts unknown with failed: %s', (_name, results, expected) => {
    expect(p(results)).toEqual(expected);
  });
  it('priority', () => {
    expect(p(mk(10, 10), 10, true, true)).toEqual({ pause: true, reason: 'tenant_suspended' });
    expect(p(mk(10, 10), 10, true)).toEqual({ pause: true, reason: 'channel_down' });
  });
});

describe('CAMPAIGN_SKIP_REASONS', () => {
  it('has the S6-09c reasons: link_unavailable, campaign_completed, send_expired (in that order), then the lookup ones', () => {
    expect(CAMPAIGN_SKIP_REASONS.slice(-7)).toEqual([
      'link_unavailable',
      'campaign_completed',
      'send_expired',
      'zalo_not_found',
      'zalo_conflict',
      'lookup_failed',
      'zalo_account_disabled',
    ]);
  });

  it('every reason fits the reason_code CHECK of campaign_recipients', () => {
    for (const reason of CAMPAIGN_SKIP_REASONS) expect(reason).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
  });
});

describe('decideRecipient deactivated Zalo account', () => {
  const input = {
    now: Date.parse('2027-01-04T10:00:00+07:00'),
    rules: {
      sendWindowStart: '08:00',
      sendWindowEnd: '20:00',
      maxPerCustomer7d: 2,
      autoPauseErrorPct: 10,
    },
    merged: false,
    hasThread: true,
    optedOut: false,
    conversationStatuses: [],
    lastContactAt: null,
    queuedAtTimes: [],
  };

  it('skips a recipient whose Zalo account is deactivated', () => {
    expect(decideRecipient({ ...input, accountDisabled: true })).toEqual({
      action: 'skip',
      reason: 'zalo_account_disabled',
    });
    expect(decideRecipient({ ...input, accountDisabled: false })).toEqual({ action: 'send' });
  });
});
