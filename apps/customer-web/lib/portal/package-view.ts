import { vnDate } from '../booking/time';

export type PackageTone = 'soon' | 'ok' | 'done' | 'warn';

/** A status this build does not know (a newer API) shows as active, never hidden. */
export function packageStatusView(status: string): {
  labelKey: `treatments.status.${'active' | 'near_empty' | 'completed' | 'expired'}`;
  tone: PackageTone;
} {
  switch (status) {
    case 'near_empty':
      return { labelKey: 'treatments.status.near_empty', tone: 'soon' };
    case 'completed':
      return { labelKey: 'treatments.status.completed', tone: 'done' };
    case 'expired':
      return { labelKey: 'treatments.status.expired', tone: 'warn' };
    default:
      return { labelKey: 'treatments.status.active', tone: 'ok' };
  }
}

/** The "days left" badge; null when the package does not expire soon (or an older API). */
export function expiryBadge(
  daysLeft: number | null | undefined,
): { labelKey: 'treatments.expiryToday' | 'treatments.expiryDays'; days: number } | null {
  if (typeof daysLeft !== 'number') return null;
  return {
    labelKey: daysLeft === 0 ? 'treatments.expiryToday' : 'treatments.expiryDays',
    days: daysLeft,
  };
}

/** '2027-03-31' → '31/03/2027'. */
export function formatDate(ymd: string): string {
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

/** '2027-03-31' → '31/03'. */
export function formatDay(ymd: string): string {
  const [, m, d] = ymd.split('-');
  return `${d}/${m}`;
}

/** The Vietnam calendar day (dd/MM) of an instant. */
export function dayOfInstant(iso: string): string {
  return formatDay(vnDate(iso));
}
