// S6-05a; US-CMP: campaign status table as data. Pure: roles are coarse (`create`, `approve`,
// `system`); scope checks live in the API.

export const CAMPAIGN_STATUSES = [
  'draft',
  'pending_approval',
  'scheduled',
  'running',
  'paused',
  'auto_paused',
  'completed',
  'cancelled',
  'rejected',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_PAUSE_REASONS = [
  'manual',
  'error_rate',
  'channel_down',
  'tenant_suspended',
] as const;
export type CampaignPauseReason = (typeof CAMPAIGN_PAUSE_REASONS)[number];

export type CampaignActorRole = 'create' | 'approve' | 'system';

/** `paused` pairs with `manual`, `auto_paused` with the other codes, any other status with null. */
export function pauseReasonValid(
  status: CampaignStatus,
  reason: CampaignPauseReason | null,
): boolean {
  if (status === 'paused') return reason === 'manual';
  if (status === 'auto_paused') return reason !== null && reason !== 'manual';
  return reason === null;
}

type Roles = readonly CampaignActorRole[];
const CREATE: Roles = ['create'];
const APPROVE: Roles = ['approve'];
const SYSTEM: Roles = ['system'];
const BOTH: Roles = ['create', 'approve'];

const CAMPAIGN_EDGES: Readonly<Record<CampaignStatus, Partial<Record<CampaignStatus, Roles>>>> = {
  draft: { pending_approval: CREATE, scheduled: APPROVE, cancelled: BOTH },
  rejected: { pending_approval: CREATE, scheduled: APPROVE, cancelled: BOTH },
  pending_approval: { scheduled: APPROVE, rejected: APPROVE, cancelled: BOTH },
  scheduled: { running: SYSTEM, paused: BOTH, cancelled: BOTH },
  running: { auto_paused: SYSTEM, completed: SYSTEM, paused: BOTH, cancelled: BOTH },
  paused: { scheduled: BOTH, running: BOTH, pending_approval: CREATE, cancelled: BOTH },
  auto_paused: { scheduled: APPROVE, running: APPROVE, pending_approval: CREATE, cancelled: BOTH },
  completed: {},
  cancelled: {},
};

export type CampaignTransitionResult =
  { ok: true } | { ok: false; code: 'INVALID_TRANSITION' | 'CAMPAIGN_SELF_APPROVAL' };

function isCampaignStatus(value: string): value is CampaignStatus {
  return (CAMPAIGN_STATUSES as readonly string[]).includes(value);
}

export function checkCampaignTransition(input: {
  from: string;
  to: string;
  roles: readonly CampaignActorRole[];
  // Required on purpose: the anti self-approval / resume guards must never be skipped by omission.
  isCreator: boolean;
  isPausedBy: boolean;
  editedSinceApproval: boolean;
}): CampaignTransitionResult {
  const invalid = { ok: false, code: 'INVALID_TRANSITION' } as const;
  const { from, to, roles } = input;
  if (!isCampaignStatus(from) || !isCampaignStatus(to)) return invalid;
  const allowed = CAMPAIGN_EDGES[from][to];
  if (!allowed) return invalid;
  const resume =
    (from === 'paused' || from === 'auto_paused') && (to === 'scheduled' || to === 'running');
  const holds = (role: CampaignActorRole) => {
    if (!roles.includes(role) || !allowed.includes(role)) return false;
    // A creator may resume only the pause they made themselves.
    return !(resume && from === 'paused' && role === 'create' && !input.isPausedBy);
  };
  if (!allowed.some(holds)) return invalid;
  if (from === 'pending_approval' && (to === 'scheduled' || to === 'rejected')) {
    if (input.isCreator && roles.includes('approve'))
      return { ok: false, code: 'CAMPAIGN_SELF_APPROVAL' };
  }
  if (resume && input.editedSinceApproval) return invalid;
  return { ok: true };
}

/** Where a resumed campaign goes: back to scheduled before its start, else straight to running. */
export function resumeTarget(startsAt: number, now: number): 'scheduled' | 'running' {
  return now < startsAt ? 'scheduled' : 'running';
}

export function isEditableCampaignStatus(status: string): boolean {
  return (
    status === 'draft' || status === 'rejected' || status === 'paused' || status === 'auto_paused'
  );
}
