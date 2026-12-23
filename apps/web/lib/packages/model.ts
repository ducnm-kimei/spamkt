// S13-02a: pure helpers of the "Liệu trình" tab. "Sắp hết" is never recomputed here: the server
// sends displayStatus.
import { createCustomerPackageBodySchema } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';
import { parseVnd } from '@/lib/billing/mutations';

export type CustomerPackage = components['schemas']['CustomerPackageDto'];
export type CreateCustomerPackageBodyDto = components['schemas']['CreateCustomerPackageBodyDto'];
type UpdateCustomerPackageBodyDto = components['schemas']['UpdateCustomerPackageBodyDto'];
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

export const canEditPackage = (pkg: Pick<CustomerPackage, 'status'>) => pkg.status !== 'cancelled';

/** "Trừ 1 buổi" only on a live package. */
export const canUseSession = (pkg: Pick<CustomerPackage, 'displayStatus'>) =>
  pkg.displayStatus === 'active' || pkg.displayStatus === 'near_empty';

/** "Hoàn 1 buổi" needs a session that was used and a package that is not cancelled. */
export const canReversePackage = (pkg: Pick<CustomerPackage, 'status' | 'usedSessions'>) =>
  pkg.status !== 'cancelled' && pkg.usedSessions > 0;

/** Usages that can still be reversed: not a reversal row, not reversed, not a reversal itself. */
export const reversibleUsages = <
  T extends Pick<PackageUsage, 'kind' | 'reversed' | 'reversesUsageId'>,
>(
  list: T[],
): T[] =>
  list.filter(
    (u) => u.kind !== 'manual_reversal' && !u.reversed && (u.reversesUsageId ?? null) === null,
  );

/** The form as typed: every field is text, `branchId` `''` is every branch. */
export interface PackageForm {
  title: string;
  branchId: string;
  expiresOn: string;
  price: string;
  note: string;
  /** `price`: the line amount of a custom package sold with an order. */
  items: { serviceId: string; sessions: string; price?: string }[];
  /** Set when the package comes from a catalogue template (create only; the server copies it). */
  catalogPackageId?: string | null;
}

/**
 * The create body, or null when the form is not valid (nothing is sent). `priced` (S31-01): every
 * line carries its `priceVnd` and there is no reference price.
 */
export function createBody(form: PackageForm, priced = false): CreateCustomerPackageBodyDto | null {
  const typed = priced ? '' : form.price.trim();
  const referencePriceVnd = typed === '' ? null : parseVnd(typed);
  if (typed !== '' && referencePriceVnd === null) return null;
  const items: { serviceId: string; sessionsIncluded: number; priceVnd?: number }[] = [];
  for (const line of form.items) {
    if (!/^\d+$/.test(line.sessions.trim())) return null;
    const item = { serviceId: line.serviceId, sessionsIncluded: Number(line.sessions.trim()) };
    if (!priced) {
      items.push(item);
      continue;
    }
    const priceVnd = parseVnd(line.price ?? '');
    if (priceVnd === null) return null;
    items.push({ ...item, priceVnd });
  }
  const parsed = createCustomerPackageBodySchema.safeParse({
    title: form.title,
    branchId: form.branchId || null,
    expiresOn: form.expiresOn || null,
    ...(priced ? {} : { referencePriceVnd }),
    internalNote: form.note || null,
    items,
    ...(form.catalogPackageId ? { catalogPackageId: form.catalogPackageId } : {}),
  });
  return parsed.success ? parsed.data : null;
}

/** S31-01: sold per line, so lines and price never change. */
export const isPricedPackage = (pkg: Pick<CustomerPackage, 'items'>) =>
  pkg.items.some((item) => typeof item.priceVnd === 'number');

/** Only the changed fields plus `version`; null when invalid or nothing changed. */
export function updateBody(
  pkg: CustomerPackage,
  form: PackageForm,
  itemsLocked: boolean,
): UpdateCustomerPackageBodyDto | null {
  const next = createBody(form);
  if (next === null) return null;
  const priced = isPricedPackage(pkg);
  const changed: Record<string, unknown> = {};
  if (next.title !== pkg.title) changed.title = next.title;
  if ((next.branchId ?? null) !== pkg.branchId) changed.branchId = next.branchId ?? null;
  if ((next.expiresOn ?? null) !== pkg.expiresOn) changed.expiresOn = next.expiresOn ?? null;
  if (!priced && (next.referencePriceVnd ?? null) !== pkg.referencePriceVnd) {
    changed.referencePriceVnd = next.referencePriceVnd ?? null;
  }
  if ((next.internalNote ?? null) !== pkg.internalNote) {
    changed.internalNote = next.internalNote ?? null;
  }
  const before = pkg.items.map((i) => ({
    serviceId: i.serviceId,
    sessionsIncluded: i.sessionsIncluded,
  }));
  if (!priced && !itemsLocked && JSON.stringify(next.items) !== JSON.stringify(before)) {
    changed.items = next.items;
  }
  if (Object.keys(changed).length === 0) return null;
  return { version: pkg.version, ...changed } as UpdateCustomerPackageBodyDto;
}
