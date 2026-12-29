import { readFileSync } from 'node:fs';
import { CAMPAIGN_RECIPIENT_VIEW_STATUSES, CAMPAIGN_STATUSES } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import type { Me } from '../lib/auth/use-me';
import {
  actionErrorKey,
  branchNameOf,
  campaignCovers,
  canCancel,
  canDecide,
  canEdit,
  canPause,
  canResume,
  canSchedule,
  canSubmit,
  countsOf,
  guardrailItems,
  historyActor,
  historyReasonKey,
  parseDetailTab,
  parseKind,
  parseStatus,
  pauseNotice,
  RECIPIENT_REASON_CODES,
  RECIPIENT_STATUS_TONE,
  recipientName,
  recipientReasonKey,
  reportAllowed,
  STATUS_TONE,
  type Campaign,
} from '../lib/campaign/model';

const vi = JSON.parse(readFileSync(new URL('../messages/vi.json', import.meta.url), 'utf8')) as {
  campaign: {
    status: Record<string, string>;
    recipientStatus: Record<string, string>;
    skip: Record<string, string>;
    error: Record<string, string>;
  };
};
const zero = { pending: 0, queued: 0, sent: 0, unknown: 0, failed: 0, skipped: 0 };

describe('campaign model', () => {
  it('has a tone and a label for every status', () => {
    for (const status of CAMPAIGN_STATUSES) {
      expect(STATUS_TONE[status]).toBeTruthy();
      expect(vi.campaign.status[status]).toBeTruthy();
    }
  });
  it('parses kind and status from the URL', () => {
    expect(['drip', 'bogus', null, 'broadcast', 'su-kien'].map(parseKind)).toEqual([
      'drip',
      'tat-ca',
      'tat-ca',
      'broadcast',
      'su-kien',
    ]);
    expect(['running', 'bogus', null].map(parseStatus)).toEqual(['running', null, null]);
  });
  it('counts recipients', () => {
    expect(countsOf({ recipientCounts: zero })).toMatchObject({ expected: 0, waiting: 0 });
    expect(
      countsOf({
        recipientCounts: {
          pending: 149,
          queued: 1,
          sent: 120,
          unknown: 7,
          failed: 2,
          skipped: 41,
        },
      }),
    ).toEqual({ expected: 320, sent: 120, unknown: 7, failed: 2, skipped: 41, waiting: 150 });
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

describe('campaign pause/resume rules', () => {
  const U = '0190b2c0-0000-7000-8000-000000000001';
  const V = '0190b2c0-0000-7000-8000-000000000002';
  const NONE = { all: false, branchIds: [], assigned: false, own: false };
  const ALL = { all: true, branchIds: [], assigned: false, own: false };
  const meWith = (perms: Record<string, typeof ALL>) =>
    ({ user: { id: U }, permissions: perms }) as never;
  const create = meWith({ 'campaign.create': ALL });
  const approve = meWith({ 'campaign.approve': ALL });
  const both = meWith({ 'campaign.create': ALL, 'campaign.approve': ALL });
  const c = (status: string, over: Record<string, unknown> = {}) =>
    ({ status, pausedBy: null, editedSinceApproval: false, ...over }) as never;
  const rows: [string, unknown, unknown, boolean, boolean][] = [
    ['running', create, null, false, false],
    ['scheduled', approve, null, false, false],
    ['paused', create, U, false, true],
    ['paused', create, V, false, false],
    ['paused', approve, V, false, true],
    ['paused', approve, V, true, false],
    ['auto_paused', create, null, false, false],
    ['auto_paused', approve, null, false, true],
    ['paused', create, null, false, false],
  ];
  it.each(rows)('%s %#', (status, me, pausedBy, edited, resume) => {
    const campaign = c(status, { pausedBy, editedSinceApproval: edited });
    expect(canResume(campaign, me as never)).toBe(resume);
    expect(canPause(campaign, me as never)).toBe(status === 'running' || status === 'scheduled');
  });
  it('hides pause after permissions are revoked', () => {
    const revoked = meWith({ 'campaign.create': NONE, 'campaign.approve': NONE });
    expect(canPause(c('running'), revoked)).toBe(false);
  });
  it('allows neither in other statuses', () => {
    for (const status of ['draft', 'pending_approval', 'rejected', 'completed', 'cancelled']) {
      expect(canPause(c(status), both)).toBe(false);
      expect(canResume(c(status), both)).toBe(false);
    }
  });
  it('maps errors to keys', () => {
    const err = (status: number, code: string) => new ApiError(status, null, 'r', code as never);
    expect(actionErrorKey(new Error('x'))).toBe('generic');
    expect(actionErrorKey(err(409, 'VERSION_CONFLICT'))).toBe('versionConflict');
    expect(actionErrorKey(err(409, 'INVALID_TRANSITION'))).toBe('invalidTransition');
    expect(actionErrorKey(err(403, 'CAMPAIGN_DISABLED'))).toBe('disabled');
    expect(actionErrorKey(err(403, 'PERMISSION_DENIED'))).toBe('forbidden');
    expect(actionErrorKey(err(404, 'NOT_FOUND'))).toBe('notFound');
    expect(actionErrorKey(err(500, 'INTERNAL'))).toBe('generic');
  });
  it('canCancel: any open status with create or approve permission', () => {
    const ALL = { all: true, branchIds: [], assigned: false, own: false };
    const me = {
      user: { id: 'u' },
      permissions: { 'campaign.create': ALL },
      isOwner: false,
    } as never;
    for (const status of [
      'draft',
      'pending_approval',
      'scheduled',
      'running',
      'paused',
      'auto_paused',
      'rejected',
    ] as const)
      expect(canCancel({ status }, me)).toBe(true);
    for (const status of ['completed', 'cancelled'] as const)
      expect(canCancel({ status }, me)).toBe(false);
    const none = { user: { id: 'u' }, permissions: {}, isOwner: false } as never;
    expect(canCancel({ status: 'running' }, none)).toBe(false);
  });

  it('guardrailItems: fixed order, bad fields dropped', () => {
    const full = guardrailItems({
      sendWindowStart: '08:00',
      sendWindowEnd: '20:00',
      maxPerCustomer7d: 2,
      autoPauseErrorPct: 10,
    });
    expect(full.map((i) => i.key)).toEqual([
      'window',
      'perCustomer',
      'openConversation',
      'optOut',
      'unfriended',
      'autoPause',
    ]);
    expect(full[0]?.params).toEqual({ start: '08:00', end: '20:00' });
    expect(guardrailItems(null)).toEqual([]);
    expect(guardrailItems({}).map((i) => i.key)).toEqual([
      'openConversation',
      'optOut',
      'unfriended',
    ]);
    expect(
      guardrailItems({ sendWindowStart: 8, sendWindowEnd: '20:00' }).map((i) => i.key),
    ).not.toContain('window');
  });

  it('history helpers', () => {
    expect(historyActor(null, 'U')).toBe('system');
    expect(historyActor('U', 'U')).toBe('self');
    expect(historyActor('V', 'U')).toBe('staff');
    expect(historyReasonKey('manual')).toBe('manual');
    expect(historyReasonKey('weird_code')).toBeNull();
    expect(historyReasonKey(null)).toBeNull();
  });
});

describe('campaign review rules', () => {
  const ALL = { all: true, branchIds: [], assigned: false, own: false };
  const BRANCH = { ...ALL, all: false, branchIds: ['branch-a'] };
  const NONE = { ...ALL, all: false };
  const actor = (permissions: Me['permissions']): Pick<Me, 'user' | 'permissions'> => ({
    user: { id: 'reviewer', fullName: 'Reviewer', email: null, phoneMasked: null },
    permissions,
  });
  const owner = actor({ 'campaign.approve': ALL });
  const manager = actor({ 'campaign.approve': BRANCH });
  const campaign = (
    status: Campaign['status'],
    branchId = 'branch-a',
    createdBy = 'creator',
  ): Pick<Campaign, 'status' | 'branchId' | 'createdBy'> => ({ status, branchId, createdBy });

  it.each<[Me['permissions'], string, boolean]>([
    [{ 'campaign.create': ALL, 'campaign.approve': ALL }, 'branch-a', true],
    [{ 'campaign.create': ALL, 'campaign.approve': ALL }, 'branch-b', true],
    [{ 'campaign.create': BRANCH }, 'branch-a', true],
    [{ 'campaign.create': BRANCH }, 'branch-b', false],
    [{ 'campaign.approve': { ...BRANCH, branchIds: ['branch-b'] } }, 'branch-b', true],
    [{ 'campaign.approve': { ...BRANCH, branchIds: ['branch-b'] } }, 'branch-a', false],
    [{}, 'branch-a', false],
  ])('reportAllowed %#', (permissions, branchId, expected) => {
    expect(reportAllowed(actor(permissions), branchId)).toBe(expected);
  });

  it.each([
    ['draft', true],
    ['rejected', true],
    ['paused', true],
    ['auto_paused', true],
    ['pending_approval', false],
    ['scheduled', false],
    ['running', false],
    ['completed', false],
    ['cancelled', false],
  ] as const)('canEdit: %s', (status, expected) => {
    expect(canEdit(campaign(status), actor({ 'campaign.create': BRANCH }))).toBe(expected);
    expect(canEdit(campaign(status, 'branch-b'), actor({ 'campaign.create': ALL }))).toBe(expected);
  });

  it('requires campaign.create covering the campaign branch to edit', () => {
    expect(canEdit(campaign('draft', 'branch-b'), actor({ 'campaign.create': BRANCH }))).toBe(
      false,
    );
    const revoked: Me['permissions'][] = [
      {},
      { 'campaign.create': NONE },
      { 'campaign.approve': ALL },
    ];
    for (const permissions of revoked)
      expect(canEdit(campaign('draft'), actor(permissions))).toBe(false);
  });

  it.each(['campaign.create', 'campaign.approve'] as const)('covers the branch for %s', (key) => {
    expect(campaignCovers(actor({ [key]: ALL }), key, 'branch-b')).toBe(true);
    expect(campaignCovers(actor({ [key]: BRANCH }), key, 'branch-a')).toBe(true);
    expect(campaignCovers(actor({ [key]: BRANCH }), key, 'branch-b')).toBe(false);
    expect(campaignCovers(actor({}), key, 'branch-a')).toBe(false);
    expect(campaignCovers(actor({ [key]: NONE }), key, 'branch-a')).toBe(false);
    expect(
      campaignCovers(actor({ [key]: { ...NONE, own: true, assigned: true } }), key, 'branch-a'),
    ).toBe(false);
  });

  it.each([
    ['draft', 'branch-a', true],
    ['rejected', 'branch-a', true],
    ['draft', 'branch-b', false],
    ['pending_approval', 'branch-a', false],
    ['running', 'branch-a', false],
  ] as const)('canSubmit: %s in %s', (status, branchId, expected) => {
    const creator = actor({ 'campaign.create': BRANCH });
    expect(canSubmit(campaign(status, branchId), creator)).toBe(expected);
  });

  it.each([
    [owner, null, 'draft', 'branch-a', true],
    [owner, { approvalRequired: true }, 'rejected', 'branch-b', true],
    [manager, null, 'draft', 'branch-a', false],
    [manager, { approvalRequired: false }, 'draft', 'branch-a', true],
    [manager, { approvalRequired: true }, 'draft', 'branch-a', false],
    [manager, { approvalRequired: false }, 'draft', 'branch-b', false],
    [owner, null, 'pending_approval', 'branch-a', false],
  ] as const)('canSchedule %#', (me, settings, status, branchId, expected) => {
    expect(canSchedule(campaign(status, branchId), me, settings)).toBe(expected);
  });

  it.each([
    [owner, null, 'pending_approval', 'creator', 'branch-a', true],
    [owner, null, 'pending_approval', 'reviewer', 'branch-a', false],
    [manager, null, 'pending_approval', 'creator', 'branch-a', false],
    [manager, { approvalRequired: false }, 'pending_approval', 'creator', 'branch-a', true],
    [manager, { approvalRequired: true }, 'pending_approval', 'creator', 'branch-a', false],
    [manager, { approvalRequired: false }, 'pending_approval', 'creator', 'branch-b', false],
    [owner, null, 'draft', 'creator', 'branch-a', false],
  ] as const)('canDecide %#', (me, settings, status, createdBy, branchId, expected) => {
    expect(canDecide(campaign(status, branchId, createdBy), me, settings)).toBe(expected);
  });

  const revokedPermissions: Me['permissions'][] = [{}, { 'campaign.approve': NONE }];
  it.each(revokedPermissions)('hides review actions after revocation: %j', (p) => {
    const revoked = actor(p);
    expect(canSubmit(campaign('draft'), revoked)).toBe(false);
    expect(canSchedule(campaign('draft'), revoked, { approvalRequired: false })).toBe(false);
    const pending = campaign('pending_approval');
    expect(canDecide(pending, revoked, { approvalRequired: false })).toBe(false);
    // Create permission remains sufficient to submit; it never grants approval or scheduling.
    const creator = actor({ ...p, 'campaign.create': ALL });
    expect(canSubmit(campaign('rejected'), creator)).toBe(true);
    expect(canSchedule(campaign('draft'), creator, { approvalRequired: false })).toBe(false);
    expect(canDecide(campaign('pending_approval'), creator, null)).toBe(false);
  });
});

describe('recipient helpers', () => {
  it('parses the detail tab', () => {
    expect(['nguoi-nhan', 'bogus', null].map(parseDetailTab)).toEqual([
      'nguoi-nhan',
      'tong-quan',
      'tong-quan',
    ]);
  });
  it('has a tone and label for every recipient status', () => {
    for (const s of CAMPAIGN_RECIPIENT_VIEW_STATUSES) {
      expect(RECIPIENT_STATUS_TONE[s]).toBeTruthy();
      expect(vi.campaign.recipientStatus[s]).toBeTruthy();
    }
    expect(RECIPIENT_STATUS_TONE.unknown).toBe('warning');
    expect(vi.campaign.recipientStatus.unknown).toBe('Không rõ kết quả');
  });
  it('has an API-valid code and a label for every reason code', () => {
    for (const code of RECIPIENT_REASON_CODES) {
      expect(code).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
      expect(vi.campaign.skip[code] ?? vi.campaign.error[code]).toBeTruthy();
    }
    expect(new Set(RECIPIENT_REASON_CODES).size).toBe(RECIPIENT_REASON_CODES.length);
  });
  it('names a recipient by name, else by short id', () => {
    expect(recipientName({ name: 'Ngọc Anh', shortId: 'a1b2' })).toEqual({
      kind: 'name',
      value: 'Ngọc Anh',
    });
    for (const name of [null, '']) {
      expect(recipientName({ name, shortId: 'a1b2' })).toEqual({ kind: 'short', shortId: 'a1b2' });
    }
  });
  it('maps reason codes to label keys, never raw codes', () => {
    const key = (status: 'skipped' | 'failed' | 'sent' | 'pending', reasonCode: string | null) =>
      recipientReasonKey({ status, reasonCode });
    expect(key('skipped', 'open_conversation')).toBe('skip.open_conversation');
    expect(key('skipped', 'weird')).toBe('skip.unknown');
    expect(key('failed', 'blocked')).toBe('error.blocked');
    expect(key('failed', 'weird')).toBe('error.unknown');
    expect(key('skipped', null)).toBeNull();
    expect(key('sent', 'blocked')).toBeNull();
    expect(key('pending', null)).toBeNull();
  });
});
