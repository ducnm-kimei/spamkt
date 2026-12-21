import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import type { Me } from '../lib/auth/use-me';
import {
  BOOKING_KEYS,
  bookingBranches,
  bookingErrorKey,
  bookingScope,
  isBookingAll,
} from '../lib/booking/access';
import { ownerMe, uid } from './helpers/api-harness';

const NONE = { all: false, branchIds: [], assigned: false, own: false };
const ALL = { ...NONE, all: true };
const BRANCH = { ...NONE, branchIds: [uid(2)] };
const meWith = (scope?: Me['permissions'][string]): Me => ({
  ...ownerMe,
  memberships: [],
  permissions: scope ? { 'booking.settings': scope } : {},
});

describe('booking access display helpers', () => {
  it.each([
    [ALL, [uid(2), uid(3)]],
    [BRANCH, [uid(2)]],
    [NONE, []],
    [undefined, []],
  ])('returns only covered branches for scope %j', (scope, ids) => {
    expect(bookingBranches(meWith(scope)).map((branch) => branch.id)).toEqual(ids);
    expect(bookingScope(meWith(scope))).toEqual(scope);
  });

  it.each([
    [ALL, true],
    [BRANCH, false],
    [undefined, false],
  ])('identifies all-branch access for scope %j', (scope, all) => {
    expect(isBookingAll(meWith(scope))).toBe(all);
  });

  it('uses a shared booking query prefix', () => {
    expect(BOOKING_KEYS.all).toEqual(['settings', 'booking']);
  });
});

describe('bookingErrorKey', () => {
  it.each([
    ['VERSION_CONFLICT', 'conflict'],
    ['SERVICE_NAME_TAKEN', 'nameTaken'],
    ['RESOURCE_NAME_TAKEN', 'nameTaken'],
    ['SERVICE_LIMIT_REACHED', 'limit'],
    ['RESOURCE_LIMIT_REACHED', 'limit'],
    ['FUTURE_LIMIT_REACHED', 'limit'],
    ['RESOURCE_IN_USE', 'inUse'],
    ['SERVICE_ARCHIVED', 'serviceArchived'],
    ['SERVICE_IMAGE_INVALID', 'imageInvalid'],
    ['SERVICE_IMAGE_NOT_UPLOADED', 'imageNotUploaded'],
    ['OPENING_HOURS_OVERLAP', 'hoursOverlap'],
    ['PERFORMER_NOT_QUALIFIED', 'notQualified'],
    ['PERFORMER_NOT_ELIGIBLE', 'notEligible'],
    ['SERVICE_NOT_FOUND', 'notEligible'],
    ['CONSENT_VERSION_REQUIRED', 'consentRequired'],
    ['TEMPLATE_INVALID_CHARACTER', 'templateInvalid'],
    ['TEMPLATE_EMPTY', 'templateInvalid'],
    ['TEMPLATE_TOO_LONG', 'templateInvalid'],
    ['TEMPLATE_VARIABLE_INVALID', 'templateInvalid'],
    ['TEMPLATE_CONTAINS_PHONE', 'templateInvalid'],
    ['TEMPLATE_RENDERED_TOO_LONG', 'templateInvalid'],
    ['TEMPLATE_FUTURE', 'templateInvalid'],
  ])('maps %s before falling back to the HTTP status', (code, key) => {
    expect(bookingErrorKey(new ApiError(400, null, 'r', code))).toBe(key);
  });

  it.each([
    [403, 'forbidden'],
    [404, 'gone'],
    [400, 'invalid'],
    [409, 'generic'],
    [500, 'generic'],
  ])('maps HTTP %i without a booking code', (status, key) => {
    expect(bookingErrorKey(new ApiError(status, null, 'r'))).toBe(key);
  });

  it.each([new Error('VERSION_CONFLICT'), { status: 403, code: 'VERSION_CONFLICT' }, null])(
    'uses generic for a non-ApiError: %j',
    (error) => expect(bookingErrorKey(error)).toBe('generic'),
  );
});
