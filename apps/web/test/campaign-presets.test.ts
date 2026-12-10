import { describe, expect, it } from 'vitest';
import { validateCampaignTemplate, segmentFilterV1Schema } from '@spamkt/shared';
import { continuousConfig } from '@/lib/campaign/continuous';
import {
  AUDIENCE_PRESETS,
  CAMPAIGN_PRESET_KEYS,
  draftFromPreset,
  findAudienceSegment,
} from '@/lib/campaign/presets';

const NOW = Date.parse('2026-12-10T03:00:00Z');

describe('campaign presets', () => {
  it.each(CAMPAIGN_PRESET_KEYS)('%s gives a draft the server would accept', (key) => {
    const draft = draftFromPreset(key, 'b1', NOW);
    expect(draft.branchId).toBe('b1');
    expect(draft.name.length).toBeGreaterThan(0);
    if (draft.continuous) {
      const config = continuousConfig(draft.continuous);
      expect(config).not.toBeNull();
      for (const step of config!.steps)
        expect(validateCampaignTemplate(step.template).ok).toBe(true);
    } else {
      expect(validateCampaignTemplate(draft.template).ok).toBe(true);
    }
  });

  it('a one-off promo is a broadcast; the others are continuous kinds', () => {
    expect(draftFromPreset('promo', 'b1', NOW).continuous).toBeUndefined();
    expect(draftFromPreset('thankYou', 'b1', NOW).continuous?.kind).toBe('event');
    expect(draftFromPreset('welcome', 'b1', NOW).continuous?.kind).toBe('drip');
    expect(draftFromPreset('winBack', 'b1', NOW).continuous?.inactiveDays).toBe('60');
  });

  it('ready-made audiences are valid segment filters', () => {
    for (const a of AUDIENCE_PRESETS)
      expect(segmentFilterV1Schema.safeParse(a.filter).success).toBe(true);
  });
});

describe('findAudienceSegment', () => {
  const items = [
    { id: 'a', name: 'Khách VIP', branchId: 'b1' },
    { id: 'b', name: 'Khách VIP', branchId: 'b2' },
  ];
  it('matches by name within the branch only', () => {
    expect(findAudienceSegment(items, 'Khách VIP', 'b2')?.id).toBe('b');
    expect(findAudienceSegment(items, 'Khách VIP', 'b3')).toBeUndefined();
    expect(findAudienceSegment(items, 'Tất cả khách', 'b1')).toBeUndefined();
  });
});
