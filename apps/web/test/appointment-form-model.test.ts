import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  buildCreateBody,
  buildUpdateBody,
  canConfirmNow,
  formErrorKey,
} from '../lib/appointments/form';

const draft = {
  customerId: 'customer',
  branchId: 'branch',
  serviceId: 'service',
  startsAt: '2026-11-15T14:30:00+07:00',
  performerUserId: '',
  resourceId: '',
  internalNote: '  ',
};

describe('appointment form bodies', () => {
  it.each([
    [false, true, 'pending'],
    [true, false, 'pending'],
    [true, true, 'confirmed'],
  ] as const)('maps visibility %s and checked %s to %s', (visible, checked, status) => {
    const values = { ...draft, performerUserId: 'performer' };
    expect(buildCreateBody(values, visible, checked)).toEqual({
      customerId: 'customer',
      branchId: 'branch',
      serviceId: 'service',
      startsAt: draft.startsAt,
      performerUserId: 'performer',
      status,
    });
  });

  it.each([
    ['', false, '', false],
    ['performer', false, '', true],
    ['performer', true, '', false],
    ['performer', true, 'room', true],
  ] as const)(
    'requires an explicit performer and any required resource',
    (performer, needsResource, resource, allowed) => {
      expect(
        canConfirmNow({ performerUserId: performer, resourceId: resource }, needsResource),
      ).toBe(allowed);
    },
  );

  it('patches only changed editable fields and clears notes with null', () => {
    const original = {
      ...draft,
      startsAt: '2026-11-15T07:30:00Z',
      internalNote: 'Old note',
      version: 7,
    };
    expect(buildUpdateBody(draft, original)).toEqual({ version: 7, internalNote: null });
    const startsAt = '2026-11-15T15:30:00+07:00';
    expect(buildUpdateBody({ ...draft, startsAt, performerUserId: 'performer' }, original)).toEqual(
      {
        version: 7,
        startsAt,
        performerUserId: 'performer',
        internalNote: null,
      },
    );
  });

  it.each([
    [409, 'SLOT_TAKEN', 'slotTaken'],
    [409, 'VERSION_CONFLICT', 'versionConflict'],
    [422, 'PERFORMER_NOT_QUALIFIED', 'performerNotQualified'],
    [409, 'RESOURCE_IN_USE', 'resourceInUse'],
    [403, 'FORBIDDEN', 'forbidden'],
  ] as const)('maps %s %s to %s', (status, code, key) => {
    expect(formErrorKey(new ApiError(status, null, 'test', code))).toBe(key);
  });
});
