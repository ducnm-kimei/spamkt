// Internal service: callers must resolve branch scope/token authorization before calling.
import { Injectable } from '@nestjs/common';
import {
  computeAvailableSlots,
  evaluateNow,
  evaluateSlot,
  explainNoSlots,
  isStartAllowed,
  maskPhonesInText,
  type Slot,
} from '@spamkt/shared';
import { inArray } from 'drizzle-orm';
import { users } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import {
  loadAvailabilityInput,
  loadEligiblePerformers,
  type AvailabilityParams,
} from './availability.repository.js';
import { loadOverlapPolicy, loadStartMode } from './tenant-booking.repository.js';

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

  async getStaffAvailability(
    tx: Tx,
    params: AvailabilityParams,
    slots: readonly Slot[],
    includeNow = false,
  ) {
    const input = await loadAvailabilityInput(tx, params);
    const startMode = await loadStartMode(tx);
    const candidates = computeAvailableSlots({
      ...input,
      minLeadMinutes: 0,
      appointments: [],
      holds: [],
      // The generated grid always satisfies the rule: no change, no per-slot query (S18-03b).
    }).filter((slot) =>
      isStartAllowed(startMode, input.slotStepMinutes, slot.startsAt, input.timeZone),
    );
    const freeStarts = new Set(slots.map(({ startsAt }) => startsAt));
    const preferredPerformerId = input.preferredPerformerId;
    // The loader skips performers when the required resource is missing; staff still see them.
    const eligible =
      input.service.resourceKind !== null && input.resources.length === 0
        ? await loadEligiblePerformers(
            tx,
            params.branchId,
            params.serviceId,
            input.service.requiresDoctor,
          )
        : input.performers;
    const performers = preferredPerformerId
      ? eligible.filter(({ userId }) => userId === preferredPerformerId)
      : eligible;
    const performerIds = performers.map(({ userId }) => userId);
    const names = performerIds.length
      ? await tx
          .select({ userId: users.id, name: users.fullName })
          .from(users)
          .where(inArray(users.id, performerIds))
      : [];
    const nameById = new Map(names.map(({ userId, name }) => [userId, maskPhonesInText(name)]));
    // S30-03a: with a chosen performer only that one is reported, as in the slots and `nameById`.
    const now = includeNow
      ? evaluateNow({
          ...input,
          performers: input.performers.filter(({ userId }) => nameById.has(userId)),
        })
      : null;
    const staffSlots = candidates.map((slot) => ({
      startsAt: new Date(slot.startsAt).toISOString(),
      endsAt: new Date(slot.endsAt).toISOString(),
      free: freeStarts.has(slot.startsAt),
      performers: performers.map(({ userId }) => {
        const own = {
          ...input,
          minLeadMinutes: 0,
          resources: [],
          service: { ...input.service, resourceKind: null },
          preferredPerformerId: userId,
        };
        // performers[].free is staff-only; slot.free includes room/resource availability.
        const free = evaluateSlot(own, slot.startsAt) !== null;
        return {
          userId,
          name: nameById.get(userId) ?? '',
          free,
          // The override ignores other appointments only (frameFor: shift, qualification and active
          // holds still apply), so "overlappable" is exactly: free once appointments are ignored.
          overlappable:
            !free && evaluateSlot({ ...own, ignoreOverlap: true }, slot.startsAt) !== null,
        };
      }),
    }));
    return {
      slots: staffSlots,
      reason: staffSlots.some(({ free }) => free)
        ? null
        : explainNoSlots({ ...input, minLeadMinutes: 0 }),
      performers: performers.map(({ userId }) => ({ userId, name: nameById.get(userId) ?? '' })),
      overlapOverrideAllowed: (await loadOverlapPolicy(tx)) === 'staff_override',
      startMode,
      exactStartAllowed: startMode === 'exact',
      slotStepMinutes: input.slotStepMinutes,
      ...(now
        ? {
            now: {
              startsAt: new Date(now.startsAt).toISOString(),
              refusal: now.refusal,
              performers: now.performers.map((p) => ({
                ...p,
                name: nameById.get(p.userId) ?? '',
              })),
              freeResourceIds: now.freeResourceIds,
            },
          }
        : {}),
    };
  }
}
