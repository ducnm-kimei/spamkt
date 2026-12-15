import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import { moveErrorKey } from '../lib/shifts/use-move-appointment';
import messages from '../messages/vi.json';

const err = (status: number, code?: string) =>
  new ApiError(status, null, '', code as ApiError['code']);

describe('moveErrorKey', () => {
  it.each([
    [422, 'START_NOT_ON_STEP', 'offStep'],
    [409, 'PERFORMER_OFF_SHIFT', 'offShift'],
    [409, 'SLOT_TAKEN', 'slotTaken'],
    [409, 'INVALID_STATE', 'invalidState'],
    [409, 'VERSION_CONFLICT', 'conflict'],
    [403, undefined, 'forbidden'],
    [404, undefined, 'gone'],
    [422, 'BAD_REQUEST', 'generic'],
  ])('maps %s %s to %s', (status, code, key) => {
    expect(moveErrorKey(err(status, code))).toBe(key);
  });

  it('falls back to generic for non-API errors', () => {
    expect(moveErrorKey(new Error('x'))).toBe('generic');
    expect(moveErrorKey(null)).toBe('generic');
  });

  it('has a message for every key', () => {
    const catalog = messages.schedule.move.error as Record<string, string>;
    const keys = [
      moveErrorKey(err(422, 'START_NOT_ON_STEP')),
      moveErrorKey(err(409, 'PERFORMER_OFF_SHIFT')),
      moveErrorKey(err(409, 'SLOT_TAKEN')),
      moveErrorKey(err(409, 'INVALID_STATE')),
      moveErrorKey(err(409, 'VERSION_CONFLICT')),
      moveErrorKey(err(403)),
      moveErrorKey(err(404)),
      moveErrorKey(null),
    ];
    for (const key of keys) expect(catalog[key]).toBeTruthy();
  });
});
