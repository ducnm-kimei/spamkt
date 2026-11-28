import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_PAUSE_REASONS,
  CAMPAIGN_STATUSES,
  checkCampaignTransition,
  isEditableCampaignStatus,
  isEditableCampaignStatusOf,
  pauseReasonValid,
  resumeTarget,
  type CampaignActorRole,
  type CampaignStatus,
} from './campaign-status.ts';

type Edge = [CampaignStatus, CampaignStatus, CampaignActorRole[]];
const edges: Edge[] = [
  ['draft', 'pending_approval', ['create']],
  ['draft', 'scheduled', ['approve']],
  ['rejected', 'pending_approval', ['create']],
  ['rejected', 'scheduled', ['approve']],
  ['pending_approval', 'scheduled', ['approve']],
  ['pending_approval', 'rejected', ['approve']],
  ['scheduled', 'running', ['system']],
  ['scheduled', 'paused', ['create', 'approve']],
  ['running', 'auto_paused', ['system']],
  ['running', 'completed', ['system']],
  ['running', 'paused', ['create', 'approve']],
  ['paused', 'scheduled', ['create', 'approve']],
  ['paused', 'running', ['create', 'approve']],
  ['paused', 'pending_approval', ['create']],
  ['auto_paused', 'scheduled', ['approve']],
  ['auto_paused', 'running', ['approve']],
  ['auto_paused', 'pending_approval', ['create']],
  ...(
    [
      'draft',
      'pending_approval',
      'scheduled',
      'running',
      'paused',
      'auto_paused',
      'rejected',
    ] as const
  ).map((s): Edge => [s, 'cancelled', ['create', 'approve']]),
];
const roles: CampaignActorRole[] = ['create', 'approve', 'system'];

const NO_FLAGS = { isCreator: false, isPausedBy: false, editedSinceApproval: false } as const;
type Flags = { isCreator: boolean; isPausedBy: boolean; editedSinceApproval: boolean };
const check = (from: string, to: string, r: CampaignActorRole[], flags: Partial<Flags> = {}) =>
  checkCampaignTransition({ from, to, roles: r, ...NO_FLAGS, ...flags });

describe('checkCampaignTransition', () => {
  it('matches the hand table for all 81 pairs and each role', () => {
    expect(CAMPAIGN_STATUSES).toHaveLength(9);
    for (const from of CAMPAIGN_STATUSES) {
      for (const to of CAMPAIGN_STATUSES) {
        for (const role of roles) {
          const edge = edges.find((e) => e[0] === from && e[1] === to);
          // paused -> scheduled|running by `create` needs isPausedBy
          const expected = !!edge && edge[2].includes(role);
          const r = check(from, to, [role], { isPausedBy: true });
          expect(r.ok, `${from}->${to} ${role}`).toBe(expected);
          if (!r.ok) expect(r.code).toBe('INVALID_TRANSITION');
        }
      }
    }
  });
  it('terminal, unknown and same-status are invalid', () => {
    for (const from of ['completed', 'cancelled', 'bogus', 'draft']) {
      const to = from === 'draft' ? 'draft' : 'running';
      expect(check(from, to, ['create', 'approve', 'system'])).toEqual({
        ok: false,
        code: 'INVALID_TRANSITION',
      });
    }
    expect(check('draft', 'bogus', ['create']).ok).toBe(false);
  });
  it('self approval', () => {
    for (const to of ['scheduled', 'rejected']) {
      expect(check('pending_approval', to, ['approve'], { isCreator: true })).toEqual({
        ok: false,
        code: 'CAMPAIGN_SELF_APPROVAL',
      });
    }
    expect(check('pending_approval', 'scheduled', ['approve'], { isCreator: false }).ok).toBe(true);
  });
  it('edited campaign cannot resume', () => {
    for (const from of ['paused', 'auto_paused']) {
      for (const to of ['scheduled', 'running']) {
        expect(check(from, to, ['approve'], { editedSinceApproval: true })).toEqual({
          ok: false,
          code: 'INVALID_TRANSITION',
        });
      }
    }
    expect(check('paused', 'pending_approval', ['create'], { editedSinceApproval: true }).ok).toBe(
      true,
    );
  });
  it('create role resume rules', () => {
    expect(check('auto_paused', 'running', ['create']).ok).toBe(false);
    expect(check('paused', 'running', ['create']).ok).toBe(false);
    expect(check('paused', 'running', ['create'], { isPausedBy: true }).ok).toBe(true);
    expect(check('paused', 'running', ['create', 'approve']).ok).toBe(true);
  });
  // Guard flags are required inputs: every row states all three explicitly.
  it.each([
    {
      name: 'creator with approve role approving own campaign',
      from: 'pending_approval',
      to: 'scheduled',
      roles: ['approve'],
      flags: { isCreator: true, isPausedBy: false, editedSinceApproval: false },
      expected: { ok: false, code: 'CAMPAIGN_SELF_APPROVAL' },
    },
    {
      name: 'creator with approve role rejecting own campaign',
      from: 'pending_approval',
      to: 'rejected',
      roles: ['approve'],
      flags: { isCreator: true, isPausedBy: false, editedSinceApproval: false },
      expected: { ok: false, code: 'CAMPAIGN_SELF_APPROVAL' },
    },
    {
      name: 'create-only role resuming a pause made by someone else (to running)',
      from: 'paused',
      to: 'running',
      roles: ['create'],
      flags: { isCreator: true, isPausedBy: false, editedSinceApproval: false },
      expected: { ok: false, code: 'INVALID_TRANSITION' },
    },
    {
      name: 'create-only role resuming a pause made by someone else (to scheduled)',
      from: 'paused',
      to: 'scheduled',
      roles: ['create'],
      flags: { isCreator: true, isPausedBy: false, editedSinceApproval: false },
      expected: { ok: false, code: 'INVALID_TRANSITION' },
    },
    {
      name: 'own pause but edited since approval',
      from: 'paused',
      to: 'running',
      roles: ['create'],
      flags: { isCreator: true, isPausedBy: true, editedSinceApproval: true },
      expected: { ok: false, code: 'INVALID_TRANSITION' },
    },
    {
      name: 'approver resuming auto_paused after edit',
      from: 'auto_paused',
      to: 'scheduled',
      roles: ['create', 'approve'],
      flags: { isCreator: false, isPausedBy: false, editedSinceApproval: true },
      expected: { ok: false, code: 'INVALID_TRANSITION' },
    },
    {
      name: 'own pause, not edited',
      from: 'paused',
      to: 'scheduled',
      roles: ['create'],
      flags: { isCreator: true, isPausedBy: true, editedSinceApproval: false },
      expected: { ok: true },
    },
  ] as const)('$name', ({ from, to, roles: r, flags, expected }) => {
    expect(checkCampaignTransition({ from, to, roles: r, ...flags })).toEqual(expected);
  });
});

// S7-06d: continuous kinds never pass through `scheduled`; approval/resume go straight to running
// and an edit of a running campaign returns to approval. No kind (or broadcast) keeps the table above.
const continuousEdges: Edge[] = [
  ['draft', 'pending_approval', ['create']],
  ['draft', 'running', ['approve']],
  ['rejected', 'pending_approval', ['create']],
  ['rejected', 'running', ['approve']],
  ['pending_approval', 'running', ['approve']],
  ['pending_approval', 'rejected', ['approve']],
  ['running', 'auto_paused', ['system']],
  ['running', 'completed', ['system']],
  ['running', 'paused', ['create', 'approve']],
  ['running', 'pending_approval', ['create']],
  ['paused', 'running', ['create', 'approve']],
  ['paused', 'pending_approval', ['create']],
  ['auto_paused', 'running', ['approve']],
  ['auto_paused', 'pending_approval', ['create']],
  ...(['draft', 'pending_approval', 'running', 'paused', 'auto_paused', 'rejected'] as const).map(
    (s): Edge => [s, 'cancelled', ['create', 'approve']],
  ),
];
const checkKind = (
  kind: string | undefined,
  from: string,
  to: string,
  r: CampaignActorRole[],
  flags: Partial<Flags> = {},
) =>
  checkCampaignTransition({
    from,
    to,
    roles: r,
    ...NO_FLAGS,
    ...flags,
    ...(kind === undefined ? {} : { kind }),
  });

describe('checkCampaignTransition by kind (S7-06d)', () => {
  it('keeps the broadcast table when kind is broadcast', () => {
    for (const from of CAMPAIGN_STATUSES)
      for (const to of CAMPAIGN_STATUSES)
        for (const role of roles)
          expect(
            checkKind('broadcast', from, to, [role], { isPausedBy: true }),
            `${from}->${to}`,
          ).toEqual(check(from, to, [role], { isPausedBy: true }));
  });
  it.each(['event', 'drip', 'reactivation'])('matches the continuous table for %s', (kind) => {
    for (const from of CAMPAIGN_STATUSES) {
      for (const to of CAMPAIGN_STATUSES) {
        for (const role of roles) {
          const edge = continuousEdges.find((e) => e[0] === from && e[1] === to);
          const expected = !!edge && edge[2].includes(role);
          const r = checkKind(kind, from, to, [role], { isPausedBy: true });
          expect(r.ok, `${kind} ${from}->${to} ${role}`).toBe(expected);
          if (!r.ok) expect(r.code).toBe('INVALID_TRANSITION');
        }
      }
    }
  });
  it('lets a creator send a running continuous campaign back to approval, never a broadcast', () => {
    expect(
      checkKind('drip', 'running', 'pending_approval', ['create'], { isCreator: true }),
    ).toEqual({ ok: true });
    for (const kind of [undefined, 'broadcast'])
      expect(checkKind(kind, 'running', 'pending_approval', ['create', 'approve'])).toEqual({
        ok: false,
        code: 'INVALID_TRANSITION',
      });
  });
  it('keeps self approval, own-pause and edited guards for continuous kinds', () => {
    for (const to of ['running', 'rejected'])
      expect(checkKind('event', 'pending_approval', to, ['approve'], { isCreator: true })).toEqual({
        ok: false,
        code: 'CAMPAIGN_SELF_APPROVAL',
      });
    expect(checkKind('event', 'paused', 'running', ['create']).ok).toBe(false);
    expect(checkKind('event', 'paused', 'running', ['create'], { isPausedBy: true }).ok).toBe(true);
    expect(checkKind('event', 'auto_paused', 'running', ['create']).ok).toBe(false);
    for (const from of ['paused', 'auto_paused'])
      expect(
        checkKind('reactivation', from, 'running', ['approve'], { editedSinceApproval: true }),
      ).toEqual({ ok: false, code: 'INVALID_TRANSITION' });
  });
  it('refuses scheduled and unknown kinds for continuous campaigns', () => {
    expect(checkKind('drip', 'draft', 'scheduled', ['approve']).ok).toBe(false);
    expect(checkKind('drip', 'pending_approval', 'scheduled', ['approve']).ok).toBe(false);
    expect(checkKind('bogus', 'draft', 'pending_approval', ['create']).ok).toBe(false);
  });
});

describe('helpers', () => {
  it('resumeTarget', () => {
    expect(resumeTarget(1000, 999)).toBe('scheduled');
    expect(resumeTarget(1000, 1000)).toBe('running');
    expect(resumeTarget(1000, 1001)).toBe('running');
  });
  it('pauseReasonValid for every pair', () => {
    for (const s of CAMPAIGN_STATUSES) {
      expect(pauseReasonValid(s, null)).toBe(s !== 'paused' && s !== 'auto_paused');
      for (const r of CAMPAIGN_PAUSE_REASONS) {
        const expected =
          s === 'paused' ? r === 'manual' : s === 'auto_paused' ? r !== 'manual' : false;
        expect(pauseReasonValid(s, r), `${s}/${r}`).toBe(expected);
      }
    }
  });
  it('editable statuses', () => {
    expect(CAMPAIGN_STATUSES.filter(isEditableCampaignStatus)).toEqual(
      ['draft', 'paused', 'auto_paused', 'rejected'].sort(
        (a, b) =>
          CAMPAIGN_STATUSES.indexOf(a as CampaignStatus) -
          CAMPAIGN_STATUSES.indexOf(b as CampaignStatus),
      ),
    );
  });
  it('editable statuses by kind: a running continuous campaign is editable, a broadcast is not', () => {
    for (const s of CAMPAIGN_STATUSES) {
      expect(isEditableCampaignStatusOf(s, 'broadcast'), s).toBe(isEditableCampaignStatus(s));
      expect(isEditableCampaignStatusOf(s, 'drip'), s).toBe(
        isEditableCampaignStatus(s) || s === 'running',
      );
    }
  });
});
