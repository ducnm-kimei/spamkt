import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_ACTORS,
  CAMPAIGN_RECIPIENT_RULES,
  campaignRecipientMatches,
  type CampaignRecipientName,
  type CampaignSubject,
} from './campaign-recipients.js';

const viewers = ['owner', 'approverAll', 'mgrQ1', 'createQ1', 'approveQ1'];

const cases = [
  ['campaign_pending_approval', true, ['owner', 'approverAll']],
  ['campaign_pending_approval', false, ['owner', 'approverAll', 'approveQ1']],
  ['campaign_decided', true, ['mgrQ1']],
  ['campaign_decided', false, ['mgrQ1']],
  ['campaign_auto_paused', true, viewers],
  ['campaign_auto_paused', false, viewers],
  ['campaign.changed', true, viewers],
  ['campaign.changed', false, viewers],
] as const;

describe('hand-authored campaign recipient rules', () => {
  it('keeps notification state maps exhaustive while accepting realtime event names', () => {
    const states: Record<CampaignRecipientName, 'pending_approval' | 'scheduled' | 'auto_paused'> =
      {
        campaign_pending_approval: 'pending_approval',
        campaign_decided: 'scheduled',
        campaign_auto_paused: 'auto_paused',
      };
    expect(
      CAMPAIGN_RECIPIENT_RULES.filter((rule) => rule.channel === 'push').map(
        (rule) => states[rule.name],
      ),
    ).toEqual(['pending_approval', 'scheduled', 'auto_paused']);
    const realtimeName: CampaignRecipientName<'realtime'> = 'campaign.changed';
    expect(
      CAMPAIGN_RECIPIENT_RULES.filter((rule) => rule.channel === 'realtime').map(
        (rule) => rule.name,
      ),
    ).toEqual([realtimeName]);
  });

  it('covers every system role, custom scope, no role and a foreign tenant', () => {
    expect(CAMPAIGN_ACTORS.map((actor) => actor.key)).toEqual([
      'owner',
      'approverAll',
      'mgrQ1',
      'mgrQ3',
      'createQ1',
      'approveQ1',
      'sale',
      'ktv',
      'doctor',
      'none',
      'foreign',
    ]);
  });

  it.each(cases)('%s with approvalRequired=%s reaches only %j', (name, approvalRequired, keys) => {
    const subject: CampaignSubject = {
      tenant: 'main',
      branchId: 'q1',
      creatorKey: 'mgrQ1',
      approvalRequired,
    };
    const rules = CAMPAIGN_RECIPIENT_RULES.filter((rule) => rule.name === name);
    expect(rules.length).toBe(name === 'campaign.changed' ? 1 : 2);
    for (const rule of rules) {
      for (const actor of CAMPAIGN_ACTORS) {
        expect(
          campaignRecipientMatches(rule, actor, subject),
          `${rule.channel}:${name}:${actor.key}`,
        ).toBe((keys as readonly string[]).includes(actor.key));
      }
    }
  });

  it.each([true, false])(
    'a creator who lost the role gets no decision (approvalRequired=%s)',
    (approvalRequired) => {
      const subject: CampaignSubject = {
        tenant: 'main',
        branchId: 'q1',
        creatorKey: 'createQ1',
        approvalRequired,
      };
      const actors = CAMPAIGN_ACTORS.map((actor) =>
        actor.key === 'createQ1' ? { ...actor, grants: {} } : actor,
      );
      for (const rule of CAMPAIGN_RECIPIENT_RULES.filter((r) => r.name === 'campaign_decided')) {
        expect(actors.filter((actor) => campaignRecipientMatches(rule, actor, subject))).toEqual(
          [],
        );
      }
    },
  );

  it('has exactly one row for every channel and event or kind', () => {
    expect(
      CAMPAIGN_RECIPIENT_RULES.map(({ channel, name }) => `${channel}:${name}`).sort(),
    ).toEqual(
      [
        'notification:campaign_pending_approval',
        'notification:campaign_decided',
        'notification:campaign_auto_paused',
        'push:campaign_pending_approval',
        'push:campaign_decided',
        'push:campaign_auto_paused',
        'realtime:campaign.changed',
      ].sort(),
    );
  });
});
