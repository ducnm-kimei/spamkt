// S6-13a: one mapper from API errors to the campaign/segment error sentences.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import { campaignErrorKey } from '../lib/campaign/errors';

const apiError = (status: number, code: string) => new ApiError(status, null, 'r', code);

describe('campaignErrorKey', () => {
  it.each([
    [409, 'SEGMENT_IN_USE', 'segmentInUse'],
    [409, 'SEGMENT_NAME_TAKEN', 'segmentNameTaken'],
    [409, 'VERSION_CONFLICT', 'versionConflict'],
    [409, 'INVALID_TRANSITION', 'invalidTransition'],
    [409, 'CAMPAIGN_LIMIT_REACHED', 'limitReached'],
    [400, 'OUTSIDE_SEND_WINDOW', 'outsideWindow'],
    [400, 'TEMPLATE_INVALID', 'templateInvalid'],
    [400, 'CAMPAIGN_KIND_UNAVAILABLE', 'kindUnavailable'],
    [400, 'CAMPAIGN_CHANNEL_UNAVAILABLE', 'channelUnavailable'],
    [400, 'CAMPAIGN_SEGMENT_UNAVAILABLE', 'segmentUnavailable'],
    [403, 'CAMPAIGN_SELF_APPROVAL', 'selfApproval'],
    [403, 'CAMPAIGN_DISABLED', 'disabled'],
  ])('maps %s %s to %s', (status, code, key) => {
    expect(campaignErrorKey(apiError(status, code))).toBe(key);
  });

  it.each([
    [403, 'PERMISSION_DENIED', 'forbidden'],
    [404, 'NOT_FOUND', 'notFound'],
    [400, 'BAD_REQUEST', 'invalid'],
    [500, 'INTERNAL', 'generic'],
  ])('falls back on the status for %s %s', (status, code, key) => {
    expect(campaignErrorKey(apiError(status, code))).toBe(key);
  });

  it.each([[new Error('x')], [null], ['SEGMENT_IN_USE']])('treats %s as generic', (value) => {
    expect(campaignErrorKey(value)).toBe('generic');
  });
});
