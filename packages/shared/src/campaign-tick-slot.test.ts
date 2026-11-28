import { describe, expect, it } from 'vitest';
import {
  campaignTickSlot,
  campaignTickSlotStart,
  nextCampaignTickSlot,
} from './campaign-schedule.ts';
import { jobEnvelopeSchema, jobRequestSchema } from './queue.ts';

describe('continuous campaign tick slots (Asia/Ho_Chi_Minh)', () => {
  it.each([
    ['2026-12-01T16:59:59.999Z', '2026-12-01T23'],
    ['2026-12-01T17:00:00.000Z', '2026-12-02T00'],
  ])('maps %s to slot %s', (instant, expected) => {
    expect(campaignTickSlot(Date.parse(instant))).toBe(expected);
  });

  it('maps the slot start to UTC and advances across calendar boundaries', () => {
    expect(new Date(campaignTickSlotStart('2026-12-02T00')).toISOString()).toBe(
      '2026-12-01T17:00:00.000Z',
    );
    expect(nextCampaignTickSlot('2026-12-31T23')).toBe('2027-01-01T00');
    expect(nextCampaignTickSlot('2027-02-28T23')).toBe('2027-03-01T00');
  });

  it.each(['2026-13-01T00', '2026-02-30T05', '2026-12-01T24', '2026-12-01 05', ''])(
    'rejects invalid slot %j',
    (slot) => expect(() => campaignTickSlotStart(slot)).toThrow(RangeError),
  );
});

describe('campaign.tick job catalogue', () => {
  const envelope = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    jobId: '0198b0f0-0000-7000-8000-000000000002',
    type: 'campaign.tick',
    version: 1,
    data: {
      campaignId: '0198b0f0-0000-7000-8000-000000000003',
      version: 2,
      slot: '2026-12-01T23',
    },
  };
  const request = {
    tenantId: envelope.tenantId,
    type: envelope.type,
    version: envelope.version,
    data: envelope.data,
  };

  it('accepts the v1 envelope', () => {
    expect(jobEnvelopeSchema.safeParse(envelope).success).toBe(true);
  });

  it('refuses extra data, a non-positive campaign version, and a malformed slot', () => {
    expect(
      jobRequestSchema.safeParse({ ...request, data: { ...request.data, extra: true } }).success,
    ).toBe(false);
    expect(
      jobRequestSchema.safeParse({ ...request, data: { ...request.data, version: 0 } }).success,
    ).toBe(false);
    expect(
      jobRequestSchema.safeParse({
        ...request,
        data: { ...request.data, slot: '2026-12-01T5' },
      }).success,
    ).toBe(false);
  });
});
