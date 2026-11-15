// Internal service: callers must resolve branch scope/token authorization before calling.
import { Injectable } from '@nestjs/common';
import { computeAvailableSlots, type Slot } from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { loadAvailabilityInput, type AvailabilityParams } from './availability.repository.js';

export { loadAvailabilityInput } from './availability.repository.js';

@Injectable()
export class AvailabilityService {
  getAvailableSlots(tenantId: string, params: AvailabilityParams): Promise<Slot[]> {
    return withTenant(tenantId, async (tx) =>
      computeAvailableSlots(await loadAvailabilityInput(tx, params)),
    );
  }
}
