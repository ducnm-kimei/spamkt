import { describe, expect, it } from 'vitest';
import {
  type JobType,
  jobEnvelopeSchema,
  jobRequestSchema,
  type SendPriority,
  sendPriorityOfJob,
} from './index.ts';

const id = (n: number) => `0198b0f0-0000-7000-8000-${String(n).padStart(12, '0')}`;

const cases: [JobType, Record<string, unknown>, SendPriority | undefined][] = [
  ['campaign.send', { recipientId: id(1) }, 'campaign'],
  ['message.send', { messageId: id(1), priority: 'manual' }, 'manual'],
  ['message.send', { messageId: id(1), priority: 'reminder' }, 'reminder'],
  ['message.send', { messageId: id(1), priority: 'campaign' }, 'campaign'],
  ['message.send', { messageId: id(1), priority: 'urgent' }, undefined],
  ['message.send', { messageId: id(1) }, undefined],
  ['media.download', { messageId: id(1) }, undefined],
  ['campaign.dispatch', { campaignId: id(1) }, undefined],
];

describe('send priority of a job (S6-09b)', () => {
  it.each(cases)('%s %j → %s', (type, data, expected) => {
    expect(sendPriorityOfJob({ type, data })).toBe(expected);
  });
});

describe('campaign.send job (S6-09b)', () => {
  const envelope = {
    tenantId: id(1),
    jobId: id(2),
    type: 'campaign.send',
    version: 1,
    channelAccountId: id(3),
    data: { recipientId: id(4) },
  };

  it('accepts an envelope on its account', () => {
    expect(jobEnvelopeSchema.safeParse(envelope).success).toBe(true);
  });

  it('refuses an envelope without channelAccountId', () => {
    const { channelAccountId: _ignored, ...rest } = envelope;
    void _ignored;
    expect(jobEnvelopeSchema.safeParse(rest).success).toBe(false);
  });

  it('lowercases recipientId and refuses extra keys', () => {
    const upper = '0198B0F0-0000-7000-8000-0000000000AB';
    const parsed = jobRequestSchema.safeParse({
      tenantId: id(1),
      type: 'campaign.send',
      version: 1,
      channelAccountId: id(3),
      data: { recipientId: upper },
    });
    expect(parsed.success && parsed.data.data).toEqual({ recipientId: upper.toLowerCase() });
    const extra = jobRequestSchema.safeParse({
      tenantId: id(1),
      type: 'campaign.send',
      version: 1,
      channelAccountId: id(3),
      data: { recipientId: id(4), messageId: id(5) },
    });
    expect(extra.success).toBe(false);
  });
});
