import { readFileSync } from 'node:fs';
import { CAMPAIGN_STATUSES } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  branchNameOf,
  countsOf,
  parseKind,
  parseStatus,
  pauseNotice,
  STATUS_TONE,
} from '../lib/campaign/model';

const vi = JSON.parse(readFileSync(new URL('../messages/vi.json', import.meta.url), 'utf8')) as {
  campaign: { status: Record<string, string> };
};
const zero = { pending: 0, queued: 0, sent: 0, failed: 0, skipped: 0 };

describe('campaign model', () => {
  it('has a tone and a label for every status', () => {
    for (const status of CAMPAIGN_STATUSES) {
      expect(STATUS_TONE[status]).toBeTruthy();
      expect(vi.campaign.status[status]).toBeTruthy();
    }
  });
  it('parses kind and status from the URL', () => {
    expect(['drip', 'bogus', null, 'broadcast'].map(parseKind)).toEqual([
      'tat-ca',
      'tat-ca',
      'tat-ca',
      'broadcast',
    ]);
    expect(['running', 'bogus', null].map(parseStatus)).toEqual(['running', null, null]);
  });
  it('counts recipients', () => {
    expect(countsOf({ recipientCounts: zero })).toMatchObject({ expected: 0, waiting: 0 });
    expect(
      countsOf({ recipientCounts: { pending: 149, queued: 0, sent: 120, failed: 2, skipped: 41 } }),
    ).toMatchObject({ expected: 312, waiting: 149 });
  });
  it('explains an automatic pause only', () => {
    const base = { status: 'auto_paused', pauseReason: 'error_rate', rulesSnapshot: null } as const;
    expect(pauseNotice({ ...base, status: 'running' })).toBeNull();
    expect(pauseNotice({ ...base, rulesSnapshot: { autoPauseErrorPct: 10 } })).toEqual({
      key: 'error_rate',
      pct: 10,
    });
    expect(pauseNotice(base)).toEqual({ key: 'error_rate_plain' });
    expect(pauseNotice({ ...base, rulesSnapshot: { autoPauseErrorPct: 'x' } })).toEqual({
      key: 'error_rate_plain',
    });
    expect(pauseNotice({ ...base, pauseReason: 'channel_down' })).toEqual({ key: 'channel_down' });
  });
  it('returns null for an unknown branch', () => {
    expect(branchNameOf({ branches: [{ id: 'a', name: 'A' }] }, 'zzz')).toBeNull();
  });
});
