// Internal service: callers must resolve branch scope/token authorization before calling.
import { Injectable } from '@nestjs/common';
import { computeAvailableSlots, evaluateSlot, maskPhonesInText, type Slot } from '@spamkt/shared';
import { inArray } from 'drizzle-orm';
import { users } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { loadAvailabilityInput, type AvailabilityParams } from './availability.repository.js';

export { loadAvailabilityInput } from './availability.repository.js';

@Injectable()
export class AvailabilityService {
  getAvailableSlots(tenantId: string, params: AvailabilityParams): Promise<Slot[]>;
  getAvailableSlots(tx: Tx, params: AvailabilityParams): Promise<Slot[]>;
  getAvailableSlots(tenantOrTx: string | Tx, params: AvailabilityParams): Promise<Slot[]> {
    const calculate = async (tx: Tx) =>
      computeAvailableSlots({ ...(await loadAvailabilityInput(tx, params)), minLeadMinutes: 0 });
    return typeof tenantOrTx === 'string'
      ? withTenant(tenantOrTx, calculate)
      : calculate(tenantOrTx);
  }

  async getStaffAvailability(tx: Tx, params: AvailabilityParams, slots: readonly Slot[]) {
    const input = await loadAvailabilityInput(tx, params);
    const candidates = computeAvailableSlots({
      ...input,
      minLeadMinutes: 0,
      appointments: [],
      holds: [],
    });
    const freeStarts = new Set(slots.map(({ startsAt }) => startsAt));
    const preferredPerformerId = input.preferredPerformerId;
    const performers = preferredPerformerId
      ? input.performers.filter(({ userId }) => userId === preferredPerformerId)
      : input.performers;
    const performerIds = performers.map(({ userId }) => userId);
    const names = performerIds.length
      ? await tx
          .select({ userId: users.id, name: users.fullName })
          .from(users)
          .where(inArray(users.id, performerIds))
      : [];
    const nameById = new Map(names.map(({ userId, name }) => [userId, maskPhonesInText(name)]));
    return candidates.map((slot) => ({
      startsAt: new Date(slot.startsAt).toISOString(),
      endsAt: new Date(slot.endsAt).toISOString(),
      free: freeStarts.has(slot.startsAt),
      performers: performers.map(({ userId }) => ({
        userId,
        name: nameById.get(userId) ?? '',
        // performers[].free is staff-only; slot.free includes room/resource availability.
        free:
          evaluateSlot(
            {
              ...input,
              minLeadMinutes: 0,
              resources: [],
              service: { ...input.service, resourceKind: null },
              preferredPerformerId: userId,
            },
            slot.startsAt,
          ) !== null,
      })),
    }));
  }
}
