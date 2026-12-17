// S13-02a: pure helpers of the "Liệu trình" tab. "Sắp hết" is never recomputed here: the server
// sends displayStatus.
import type { components } from '@/lib/api/schema';

export type CustomerPackage = components['schemas']['CustomerPackageDto'];
export type PackageUsage = components['schemas']['CustomerPackageUsageDto'];

export const PACKAGE_FILTERS = ['active', 'done', 'all'] as const;
export type PackageFilter = (typeof PACKAGE_FILTERS)[number];

export function matchesFilter(pkg: Pick<CustomerPackage, 'displayStatus'>, filter: PackageFilter) {
  if (filter === 'all') return true;
  const live = pkg.displayStatus === 'active' || pkg.displayStatus === 'near_empty';
  return filter === 'active' ? live : !live;
}

export function progressPercent(used: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

/** `YYYY-MM-DD` to `dd/MM/yyyy`, without `Date` (no time zone shift). */
export function packageDay(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}
