import { sql } from 'drizzle-orm';
import type { Tx } from '../../src/platform/db/index.js';

// Keep the test oracle independent of the availability engine's status filter.
export const OCCUPYING: ReadonlySet<string> = new Set([
  'pending',
  'proposed',
  'confirmed',
  'checked_in',
  'in_progress',
]);

export type OverlapRow = {
  id: string;
  performerId: string | null;
  resourceId: string | null;
  startsAt: Date;
  blockedUntil: Date;
  status: string;
};

export function findOverlaps(rows: readonly OverlapRow[]): [string, string][] {
  const occupying = rows
    .filter(({ status }) => OCCUPYING.has(status))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || a.id.localeCompare(b.id));
  const pairs: [string, string][] = [];
  for (const [i, a] of occupying.entries()) {
    for (let j = i + 1; j < occupying.length; j += 1) {
      const b = occupying[j]!;
      if (a.blockedUntil <= b.startsAt) break;
      if (
        (a.performerId !== null && a.performerId === b.performerId) ||
        (a.resourceId !== null && a.resourceId === b.resourceId)
      ) {
        pairs.push([a.id, b.id]);
      }
    }
  }
  return pairs;
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) / 0x100000000;
  };
}

type Kind = 'create' | 'confirm' | 'propose' | 'cancel' | 'patch' | 'hold';
export type Op = {
  kind: Kind;
  slot: number;
  target: number;
  createStatus: 'pending' | 'confirmed';
};

export function planOperations(seed: number, n: number, slots: number): Op[] {
  if (!Number.isInteger(slots) || slots < 1)
    throw new RangeError('slots must be a positive integer');
  const next = mulberry32(seed);
  return Array.from({ length: n }, () => {
    // Frequent creates and cancellations keep this small schedule under pressure and free it again.
    const roll = next();
    const kind: Kind =
      roll < 0.4
        ? 'create'
        : roll < 0.7
          ? 'cancel'
          : roll < 0.79
            ? 'patch'
            : roll < 0.86
              ? 'hold'
              : roll < 0.93
                ? 'confirm'
                : 'propose';
    return {
      kind,
      slot: Math.floor(next() * slots),
      target: Math.floor(next() * n),
      createStatus: next() < 0.75 ? 'pending' : 'confirmed',
    };
  });
}

export async function readAppointmentRows(tx: Tx): Promise<OverlapRow[]> {
  const { rows } = await tx.execute<
    Omit<OverlapRow, 'startsAt' | 'blockedUntil'> & { startsAt: string; blockedUntil: string }
  >(sql`
      SELECT id, performer_user_id AS "performerId", resource_id AS "resourceId",
        starts_at AS "startsAt", blocked_until AS "blockedUntil", status
      FROM appointments`);
  return rows.map((row) => ({
    ...row,
    startsAt: new Date(row.startsAt),
    blockedUntil: new Date(row.blockedUntil),
  }));
}
