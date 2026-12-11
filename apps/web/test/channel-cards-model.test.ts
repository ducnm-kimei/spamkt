import { SESSION_STATES } from '@spamkt/shared';
import { CircleCheck, CircleDashed, LoaderCircle, TriangleAlert } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { branchRowsOf, type BranchRow } from '../components/channel/branch-accounts';
import { channelCardsOf } from '../lib/channel/cards';
import { sessionIcon, sessionTone } from '../lib/channel/labels';
import type { ChannelAccount, ChannelHealthRow } from '../lib/channel/queries';

const account: ChannelAccount = {
  id: 'account-1',
  branchId: 'branch-1',
  displayName: 'Spa Hoa Mai Q1',
  kind: 'zalo_personal',
  desiredState: 'running',
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastConnectedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
};
const health: ChannelHealthRow = {
  id: account.id,
  branchId: account.branchId,
  branchName: 'Cơ sở Q1',
  displayName: account.displayName,
  sessionState: 'disconnected',
  unconfirmed: true,
  statusReason: 'probe_timeout',
  statusChangedAt: account.statusChangedAt,
  lastConnectedAt: null,
  lastEventAt: null,
  lastProbeAt: null,
  drops24h: 1,
};
const rows: BranchRow[] = [
  { branch: { id: 'branch-1', name: 'Cơ sở Q1' }, account },
  { branch: { id: 'branch-3', name: 'Cơ sở Q3' }, account: null },
];

describe('channelCardsOf', () => {
  it('keeps branch order and uses health matched by account id for the owner', () => {
    const cards = channelCardsOf({ owner: true, rows, health: [health] });
    expect(cards.map((card) => card.branchName)).toEqual(['Cơ sở Q1', 'Cơ sở Q3']);
    expect(cards[0]).toMatchObject({
      account: { id: account.id, displayName: account.displayName },
      sessionState: 'disconnected',
      unconfirmed: true,
    });
    expect(cards[0]?.health).toBe(health);
    expect(cards[0]?.row).toBe(rows[0]);
    expect(cards[1]).toMatchObject({ account: null, health: null, sessionState: null });
    expect(cards[1]?.row).toBe(rows[1]);
    expect(new Set(cards.map((card) => card.key)).size).toBe(2);
  });

  it('falls back to the account state when health is unavailable', () => {
    expect(channelCardsOf({ owner: true, rows, health: [] })[0]).toMatchObject({
      health: null,
      sessionState: 'connected',
      unconfirmed: false,
    });
  });

  it('does not match another account at another branch with the same name', () => {
    const other = { ...health, id: 'other-account', branchId: 'other-branch' };
    expect(channelCardsOf({ owner: true, rows, health: [other] })[0]).toMatchObject({
      health: null,
      sessionState: 'connected',
      unconfirmed: false,
    });
  });

  it('keeps every scoped health row in API order for a non-owner, with no action row', () => {
    const other = { ...health, id: 'other-account', branchName: 'Cơ sở Q3' };
    const cards = channelCardsOf({ owner: false, health: [other, health] });
    expect(cards.map((card) => card.branchName)).toEqual(['Cơ sở Q3', 'Cơ sở Q1']);
    expect(cards.map((card) => card.row)).toEqual([null, null]);
    expect(cards[0]?.health).toBe(other);
    expect(cards[1]).toMatchObject({
      account: { id: health.id, displayName: health.displayName },
      sessionState: health.sessionState,
      unconfirmed: true,
    });
  });
});

describe('branchRowsOf (S15-03c: match by the branch list, not the home branch)', () => {
  const q1 = { id: 'branch-1', name: 'Cơ sở Q1' };
  const q2 = { id: 'branch-2', name: 'Cơ sở Q2' };
  const shared = { ...account, id: 'account-2', branchId: q2.id, displayName: 'Spa Q2' };

  it('puts an account under a branch it is linked to, not only its home branch', () => {
    const rows = branchRowsOf(
      [q1],
      [shared],
      [
        {
          channelAccountId: shared.id,
          branches: [
            { branchId: q2.id, isDefault: true },
            { branchId: q1.id, isDefault: true },
          ],
        },
      ],
    );
    expect(rows).toEqual([{ branch: q1, account: shared }]);
  });

  it('leaves a branch with no linked account empty', () => {
    const rows = branchRowsOf(
      [q1],
      [shared],
      [{ channelAccountId: shared.id, branches: [{ branchId: q2.id, isDefault: true }] }],
    );
    expect(rows).toEqual([{ branch: q1, account: null }]);
  });

  it('falls back to the home branch for an account without a branch-links entry', () => {
    expect(branchRowsOf([q1, q2], [shared])).toEqual([
      { branch: q1, account: null },
      { branch: q2, account: shared },
    ]);
  });

  it('prefers the home account and keeps a second linked account on its own row', () => {
    const rows = branchRowsOf(
      [q1],
      [shared, account],
      [
        { channelAccountId: shared.id, branches: [{ branchId: q1.id, isDefault: true }] },
        { channelAccountId: account.id, branches: [{ branchId: q1.id, isDefault: false }] },
      ],
    );
    expect(rows).toEqual([
      { branch: q1, account },
      { branch: q1, account: shared },
    ]);
    const cards = channelCardsOf({ owner: true, rows, health: [] });
    expect(new Set(cards.map((card) => card.key)).size).toBe(2);
  });
});

describe('session presentation', () => {
  it.each(
    SESSION_STATES.flatMap((state) => [false, true].map((unconfirmed) => ({ state, unconfirmed }))),
  )('selects the tone for $state, unconfirmed=$unconfirmed', ({ state, unconfirmed }) => {
    expect(sessionTone(state, unconfirmed)).toBe(
      state === 'connected' && !unconfirmed ? 'success' : 'warning',
    );
  });
  it.each([false, true])('uses neutral and dashed for no account (%s)', (unconfirmed) => {
    expect(sessionTone(null, unconfirmed)).toBe('neutral');
    expect(sessionIcon(null, unconfirmed)).toBe(CircleDashed);
  });
  it.each(
    SESSION_STATES.flatMap((state) => [false, true].map((unconfirmed) => ({ state, unconfirmed }))),
  )('selects the icon for $state, unconfirmed=$unconfirmed', ({ state, unconfirmed }) => {
    const expected =
      state === 'connecting' || (state === 'connected' && unconfirmed)
        ? LoaderCircle
        : state === 'connected'
          ? CircleCheck
          : TriangleAlert;
    expect(sessionIcon(state, unconfirmed)).toBe(expected);
  });
});
