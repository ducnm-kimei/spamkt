import { describe, expect, it } from 'vitest';
import { STEP_IDS, stepFromHash, stepIdForItemCode, stepStatus } from '../lib/booking/step-status';

describe('booking setup step status', () => {
  it('lists the five setup step ids in order', () => {
    expect(STEP_IDS).toEqual([
      'booking-setup-hours',
      'booking-setup-services',
      'booking-setup-resources',
      'booking-setup-skills',
      'booking-setup-enable',
    ]);
  });

  it.each([
    ['no_opening_hours', 'booking-setup-hours'],
    ['no_service', 'booking-setup-services'],
    ['no_resource', 'booking-setup-resources'],
    ['no_doctor', 'booking-setup-skills'],
    ['no_performer', 'booking-setup-skills'],
    ['no_shift', null],
    ['x', null],
  ] as const)('maps checklist code %s to %s', (code, expected) => {
    expect(stepIdForItemCode(code)).toBe(expected);
  });

  it('marks a step done when only another step has a missing item', () => {
    expect(stepStatus('booking-setup-hours', [{ code: 'no_service' }])).toBe('done');
  });

  it('reports missing, done and null statuses', () => {
    expect(stepStatus('booking-setup-hours', [{ code: 'no_opening_hours' }])).toBe('missing');
    expect(stepStatus('booking-setup-hours', [])).toBe('done');
    expect(stepStatus('booking-setup-hours', undefined)).toBeNull();
    expect(stepStatus('booking-setup-enable', [])).toBeNull();
  });

  it('resolves only available step ids from a URL hash', () => {
    const availableWithoutEnable = STEP_IDS.filter((id) => id !== 'booking-setup-enable');
    expect(stepFromHash('#booking-setup-enable', availableWithoutEnable)).toBeNull();
    expect(stepFromHash('', STEP_IDS)).toBeNull();
    expect(stepFromHash('#other', STEP_IDS)).toBeNull();
    expect(stepFromHash('#booking-setup-skills', STEP_IDS)).toBe('booking-setup-skills');
  });
});
