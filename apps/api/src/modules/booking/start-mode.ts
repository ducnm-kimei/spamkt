import { isStartAllowed, START_NOT_ON_STEP, type AvailabilityInput } from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { loadStartMode } from './tenant-booking.repository.js';

/** S18-03b: 422 START_NOT_ON_STEP when the tenant start rule refuses `startsAt`. */
export async function assertStartAllowed(
  tx: Tx,
  input: Pick<AvailabilityInput, 'slotStepMinutes' | 'timeZone'>,
  startsAt: number,
): Promise<void> {
  if (!Number.isFinite(startsAt)) throw new AppException(422, 'BAD_REQUEST');
  const mode = await loadStartMode(tx);
  if (!isStartAllowed(mode, input.slotStepMinutes, startsAt, input.timeZone))
    throw new AppException(422, START_NOT_ON_STEP);
}
