// S6-11b: one hand-written recipient table for the campaign events, shared by the notification /
// push matrix (and by the realtime matrix of S6-11c). Sources: S6-07a scope rules, CLAUDE.md
// invariant 2. The expected result is computed only from the actor's hand-written grants; it
// never imports production scope SQL (campaign-scope.ts) or a fan-out implementation.

export type CampaignRecipientChannel = 'realtime' | 'notification' | 'push';
export type CampaignRecipientName =
  'campaign_pending_approval' | 'campaign_decided' | 'campaign_auto_paused';
export type CampaignRecipientTest = 'approver-except-creator' | 'creator-with-view' | 'view-scope';
export type CampaignGrantKey = 'campaign.create' | 'campaign.approve';
export type CampaignGrantScope = 'all' | 'branch';

export interface CampaignActor {
  /** Test name of the person; subjects name the creator by this key. */
  readonly key: string;
  readonly tenant?: 'main' | 'foreign';
  /** Branch keys ('q1', 'q3') of the actor's role assignment. */
  readonly branches: readonly string[];
  /** The actor's current grants, written by hand. */
  readonly grants: Partial<Record<CampaignGrantKey, CampaignGrantScope>>;
}

export interface CampaignSubject {
  readonly tenant: 'main' | 'foreign';
  readonly branchId: string;
  readonly creatorKey: string;
  /** Tenant setting: approvals need a spa-wide approver. */
  readonly approvalRequired: boolean;
}

export interface CampaignRecipientRule {
  readonly channel: CampaignRecipientChannel;
  readonly name: CampaignRecipientName;
  readonly test: CampaignRecipientTest;
  readonly source: string;
}

function reaches(actor: CampaignActor, key: CampaignGrantKey, branchId: string): boolean {
  const scope = actor.grants[key];
  if (scope === undefined) return false;
  return scope === 'all' || actor.branches.includes(branchId);
}
const sees = (actor: CampaignActor, branchId: string) =>
  reaches(actor, 'campaign.create', branchId) || reaches(actor, 'campaign.approve', branchId);

export function campaignRecipientMatches(
  rule: CampaignRecipientRule,
  actor: CampaignActor,
  subject: CampaignSubject,
): boolean {
  if ((actor.tenant ?? 'main') !== subject.tenant) return false;
  const at = subject.branchId;
  switch (rule.test) {
    case 'approver-except-creator':
      return (
        reaches(actor, 'campaign.approve', at) &&
        actor.key !== subject.creatorKey &&
        (!subject.approvalRequired || actor.grants['campaign.approve'] === 'all')
      );
    case 'creator-with-view':
      return actor.key === subject.creatorKey && sees(actor, at);
    case 'view-scope':
      return sees(actor, at);
  }
}

const S = 'S6-07a campaign scope; CLAUDE.md invariant 2';
export const CAMPAIGN_RECIPIENT_RULES = [
  {
    channel: 'notification',
    name: 'campaign_pending_approval',
    test: 'approver-except-creator',
    source: S,
  },
  { channel: 'notification', name: 'campaign_decided', test: 'creator-with-view', source: S },
  { channel: 'notification', name: 'campaign_auto_paused', test: 'view-scope', source: S },
  {
    channel: 'push',
    name: 'campaign_pending_approval',
    test: 'approver-except-creator',
    source: S,
  },
  { channel: 'push', name: 'campaign_decided', test: 'creator-with-view', source: S },
  { channel: 'push', name: 'campaign_auto_paused', test: 'view-scope', source: S },
] as const satisfies readonly CampaignRecipientRule[];
