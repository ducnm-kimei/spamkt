// S5-16a; permissions.md §2, §7.4 and §8. Written by hand from the document, independent of route
// metadata and of permission-specs.ts (the generic matrix stays a separate gate).
import type { Permission } from '@spamkt/shared';

export interface ShiftRouteRow {
  /** Functional permissions: with `any` one of them opens the route, with `all` every one is needed.
   * Empty = any signed-in user (the data then follows the caller's own permissions). */
  readonly permission: Permission[];
  readonly needs: 'any' | 'all';
  readonly kind: 'template' | 'shift' | 'request' | 'me-today' | 'dashboard' | 'report';
}

const manage = (kind: ShiftRouteRow['kind']): ShiftRouteRow => ({
  permission: ['shift.manage'],
  needs: 'any',
  kind,
});
const view = (kind: ShiftRouteRow['kind']): ShiftRouteRow => ({
  permission: ['shift.view'],
  needs: 'any',
  kind,
});
// Create, list and cancel are open to the requester (register) and to a manager; detail,
// approve and reject are manager-only (§7.4 items 1 and 3).
const requester: ShiftRouteRow = {
  permission: ['shift.register', 'shift.manage'],
  needs: 'any',
  kind: 'request',
};
const registerOnly: ShiftRouteRow = {
  permission: ['shift.register'],
  needs: 'any',
  kind: 'request',
};
const decide = manage('request');

const B = '/branches/:branchId';
const requestRoutes = (base: string): Record<string, ShiftRouteRow> => ({
  [`POST ${B}/${base}`]: requester,
  [`GET ${B}/${base}`]: requester,
  [`POST ${B}/${base}/:id/cancel`]: registerOnly,
  [`GET ${B}/${base}/:id`]: decide,
  [`POST ${B}/${base}/:id/approve`]: decide,
  [`POST ${B}/${base}/:id/reject`]: decide,
});

export const SHIFT_ROUTE_TABLE: Record<string, ShiftRouteRow> = {
  [`GET ${B}/shift-templates`]: view('template'),
  [`POST ${B}/shift-templates`]: manage('template'),
  [`PUT ${B}/shift-templates/:id`]: manage('template'),
  [`POST ${B}/shift-templates/suggested`]: manage('template'),
  [`GET ${B}/shifts`]: view('shift'),
  [`PUT ${B}/shifts/:userId/:workDate`]: manage('shift'),
  [`POST ${B}/shifts/copy-week`]: manage('shift'),
  [`PUT ${B}/shifts/bulk`]: manage('shift'),
  ...requestRoutes('time-off'),
  ...requestRoutes('shift-swaps'),
  'GET /me/today': {
    permission: ['appointment.view', 'shift.view'],
    needs: 'all',
    kind: 'me-today',
  },
  'GET /me/schedule': { permission: ['shift.view'], needs: 'any', kind: 'me-today' },
  'GET /dashboard': { permission: [], needs: 'any', kind: 'dashboard' },
  'GET /reports/appointments': { permission: ['report.view'], needs: 'any', kind: 'report' },
};

export const isShiftRoute = ({ route }: { readonly route: string }): boolean =>
  /^\S+ \/(?:branches\/[^/]+\/(?:shift-templates|shifts|time-off|shift-swaps)(?:\/|$)|me\/(?:today|schedule)$|dashboard$|reports\/appointments$)/.test(
    route,
  );

export function missingRows(
  rows: readonly { readonly route: string; readonly access?: string }[],
  table: Readonly<Record<string, unknown>> = SHIFT_ROUTE_TABLE,
): string[] {
  return rows
    .filter(isShiftRoute)
    .map((r) => r.route)
    .filter((r) => !(r in table))
    .sort();
}

export function staleRows(
  rows: readonly { readonly route: string }[],
  table: Readonly<Record<string, unknown>> = SHIFT_ROUTE_TABLE,
): string[] {
  const mounted = new Set(rows.map((r) => r.route));
  return Object.keys(table)
    .filter((r) => !mounted.has(r))
    .sort();
}

const DAY_MS = 86_400_000;
/** `date` (YYYY-MM-DD) moved by `days`, as YYYY-MM-DD. */
export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Day plan of the matrix, from the Vietnam day `today`: the first ISO Monday at least `from` days
 * ahead, and the offset where the free days start. copy-week writes `monday` and `monday + 7`, so
 * every later free day lies after both and never collides with either.
 */
export function planDays(today: string, from = 10): { monday: string; firstFree: number } {
  const iso = new Date(Date.parse(addDays(today, from))).getUTCDay() || 7;
  const offset = from + ((8 - iso) % 7);
  return { monday: addDays(today, offset), firstFree: offset + 8 };
}
