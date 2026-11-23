import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_PAUSE_REASONS,
  CAMPAIGN_STATUSES,
  checkCampaignTransition,
  isEditableCampaignStatus,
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
});
