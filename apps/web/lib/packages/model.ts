// S13-02a: pure helpers of the "Liệu trình" tab. "Sắp hết" is never recomputed here: the server
// sends displayStatus.
import { createCustomerPackageBodySchema, updateCustomerPackageBodySchema } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';
import { todayInVietnam } from '@/lib/appointments/model';
import {
  orderMoney,
  splitPayments,
  type CustomerOrder,
  type CustomerPayment,
} from '@/lib/billing/model';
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

/** "Hoàn 1 buổi" needs a session that was used and a package that is not cancelled or expired. */
export const canReversePackage = (pkg: Pick<CustomerPackage, 'status' | 'usedSessions'>) =>
  pkg.status !== 'cancelled' && pkg.status !== 'expired' && pkg.usedSessions > 0;

/** "Quy đổi buổi" (S33-05b): a live package sold by sessions with a session left. */
export const canConvertPackage = (
  pkg: Pick<CustomerPackage, 'kind' | 'displayStatus' | 'items'>,
): boolean =>
  pkg.kind === 'sessions' &&
  canUseSession(pkg) &&
  pkg.items.some((item) => item.remaining !== null && item.remaining > 0);

/** "Hoàn quy đổi" (S33-05e): sessions neither used nor remaining were converted. An expired package
 * also has such sessions (forfeited), but nothing can be undone on it. The last day is checked here
 * because a completed package keeps displayStatus 'completed' after it. */
export const canUndoConversion = (
  pkg: Pick<
    CustomerPackage,
    | 'status'
    | 'displayStatus'
    | 'totalSessions'
    | 'usedSessions'
    | 'remainingSessions'
    | 'expiresOn'
  >,
  today = todayInVietnam(),
): boolean =>
  pkg.totalSessions !== null &&
  pkg.remainingSessions !== null &&
  pkg.totalSessions - pkg.usedSessions - pkg.remainingSessions > 0 &&
  pkg.status !== 'cancelled' &&
  pkg.status !== 'expired' &&
  pkg.displayStatus !== 'expired' &&
  (pkg.expiresOn === null || pkg.expiresOn >= today);

export type PackageOrderState = 'paid' | 'unpaid' | 'unsold' | 'unknown';

/** The payment state of the active order that sold a package (at most one). `loaded`: every page
 * was read; `unknown` when the pages read so far cannot tell. */
export function packageOrderState(
  packageId: string,
  orders: readonly CustomerOrder[],
  payments: readonly CustomerPayment[],
  loaded: { orders: boolean; payments: boolean },
): PackageOrderState {
  const order = orders.find(
    (o) => o.status === 'active' && o.items.some((item) => item.customerPackageId === packageId),
  );
  if (!order) return loaded.orders ? 'unsold' : 'unknown';
  if (!loaded.payments) return 'unknown';
  const linked = splitPayments(payments).byOrder.get(order.id) ?? [];
  return orderMoney(order, linked).remainingVnd > 0 ? 'unpaid' : 'paid';
}

/** Usages that "Hoàn 1 buổi" can still reverse: only a use, not yet reversed. The server refuses
 * every other kind (409 PACKAGE_USAGE_NOT_REVERSIBLE). */
export const reversibleUsages = <
  T extends Pick<PackageUsage, 'kind' | 'reversed' | 'reversesUsageId'>,
>(
  list: T[],
): T[] =>
  list.filter(
    (u) =>
      (u.kind === 'auto' || u.kind === 'manual_use') &&
      !u.reversed &&
      (u.reversesUsageId ?? null) === null,
  );

/** Conversions that "Hoàn quy đổi" can still undo; the server refuses one whose balance is spent. */
export const undoableConversions = <T extends Pick<PackageUsage, 'kind' | 'reversed'>>(
  list: T[],
): T[] => list.filter((u) => u.kind === 'conversion' && !u.reversed);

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
  /** A time package (S31-03): its lines have no session count. */
  unlimited?: boolean;
  /** Days as typed; set only for a new custom time package (S31-05b). */
  validDays?: string;
}

/** The typed fields as a body, not yet validated; null when a number is not one. */
function rawBody(form: PackageForm, priced: boolean) {
  const typed = priced ? '' : form.price.trim();
  const referencePriceVnd = typed === '' ? null : parseVnd(typed);
  if (typed !== '' && referencePriceVnd === null) return null;
  const validDays = form.validDays?.trim();
  if (validDays !== undefined && !/^\d+$/.test(validDays)) return null;
  const items: { serviceId: string; sessionsIncluded: number | null; priceVnd?: number }[] = [];
  for (const line of form.items) {
    if (!form.unlimited && !/^\d+$/.test(line.sessions.trim())) return null;
    const item = {
      serviceId: line.serviceId,
      sessionsIncluded: form.unlimited ? null : Number(line.sessions.trim()),
    };
    if (!priced) {
      items.push(item);
      continue;
    }
    const priceVnd = parseVnd(line.price ?? '');
    if (priceVnd === null) return null;
    items.push({ ...item, priceVnd });
  }
  return {
    title: form.title,
    branchId: form.branchId || null,
    expiresOn: form.expiresOn || null,
    ...(validDays === undefined
      ? {}
      : { kind: 'time' as const, validDays: Number(validDays), expiresOn: null }),
    ...(priced ? {} : { referencePriceVnd }),
    internalNote: form.note || null,
    items,
    ...(form.catalogPackageId ? { catalogPackageId: form.catalogPackageId } : {}),
  };
}

/**
 * The create body, or null when the form is not valid (nothing is sent). `priced` (S31-01): every
 * line carries its `priceVnd` and there is no reference price.
 */
export function createBody(form: PackageForm, priced = false): CreateCustomerPackageBodyDto | null {
  const body = rawBody(form, priced);
  if (body === null) return null;
  const parsed = createCustomerPackageBodySchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** The form of an existing package, normalized. A time package cannot pass the create schema
 * (it already has an expiry date), so it goes through the update one. */
function editedBody(form: PackageForm): CreateCustomerPackageBodyDto | null {
  if (!form.unlimited) return createBody(form);
  const body = rawBody(form, false);
  if (body === null) return null;
  const parsed = updateCustomerPackageBodySchema.safeParse({ ...body, version: 1 });
  return parsed.success ? (parsed.data as unknown as CreateCustomerPackageBodyDto) : null;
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
  const next = editedBody(form);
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
