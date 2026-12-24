// S3-18f; US-CUS-07; brainstorm §3.8: the pure day grouping of the timeline (Asia/Ho_Chi_Minh).
import type { TimelineItem } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { groupByDay, TIMELINE_GROUPS } from '../lib/customers/timeline';

const item = (id: string, at: string) =>
  ({
    kind: 'merge',
    id,
    at,
    actor: { id: '0190b2c0-0000-7000-8000-000000000001', name: 'A' },
  }) as TimelineItem;
const NOW = new Date('2026-11-13T03:00:00Z');

describe('groupByDay', () => {
  it('puts 17:30Z on the next Vietnamese day (today) and 16:59:59Z on the day before', () => {
    const groups = groupByDay(
      [item('a', '2026-11-12T17:30:00Z'), item('b', '2026-11-12T16:59:59Z')],
      NOW,
    );
    expect(groups.map((g) => g.label)).toEqual(['today', 'yesterday']);
    expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([['a'], ['b']]);
  });

  it('keeps the order, merges the same day and formats older days dd/MM/yyyy', () => {
    const groups = groupByDay(
      [
        item('a', '2026-11-13T02:00:00Z'),
        item('b', '2026-11-13T01:00:00Z'),
        item('c', '2026-11-05T01:00:00Z'),
      ],
      NOW,
    );
    expect(groups.map((g) => g.label)).toEqual(['today', '05/11/2026']);
    expect(groups[0]?.items.map((i) => i.id)).toEqual(['a', 'b']);
  });
});

describe('TIMELINE_GROUPS', () => {
  it('maps each group to its kinds', () => {
    expect(TIMELINE_GROUPS.all).toBeUndefined();
    expect(TIMELINE_GROUPS.messages).toBe('conversation_day');
    expect(TIMELINE_GROUPS.appointments).toBe('appointment');
    expect(TIMELINE_GROUPS.campaign).toBe('campaign');
    expect(TIMELINE_GROUPS.exchanges).toBe('order_return,package_conversion');
    expect(Object.keys(TIMELINE_GROUPS)).toEqual([
      'all',
      'messages',
      'appointments',
      'campaign',
      'exchanges',
      'notes',
      'assignees',
      'profile',
      'consent',
      'clinical',
    ]);
    expect(TIMELINE_GROUPS.notes).toBe('internal_note,customer_note');
    expect(TIMELINE_GROUPS.assignees).toBe('assignee');
    expect(TIMELINE_GROUPS.profile).toBe('profile_change,merge');
    expect(TIMELINE_GROUPS.consent).toBe('consent');
    expect(TIMELINE_GROUPS.clinical).toBe('clinical');
  });
});
