'use client';
// S30-03b; invariant 2: model and write of the walk-in dialog ("Khách đến, dùng dịch vụ"). The API
// checks permission and scope again; nothing is retried, so one click sends at most one write.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { APPOINTMENTS_KEY } from '@/lib/appointments/queries';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { canUseSession, type CustomerPackage } from '@/lib/packages/model';
import { PACKAGE_KEYS } from '@/lib/packages/queries';

/** The branches where the user may both create and approve an appointment (display only). */
export function walkInBranches(me: Me): Me['branches'] {
  const create = me.permissions['appointment.create'];
  const approve = me.permissions['appointment.approve'];
  if (!create || !approve || !can(me, 'customer.view')) return [];
  return me.branches.filter(
    ({ id }) =>
      (create.all || create.assigned || create.own || create.branchIds.includes(id)) &&
      (approve.all || approve.branchIds.includes(id)),
  );
}

/** What the dialog opens on right after a package sale. */
export type WalkInPreset = { branchId: string; itemIds: string[] };

/** May the line just sold be used at the sale branch? Display only, the server decides. */
export function canUseAfterSale(
  me: Me,
  saleBranchId: string,
  packageBranchId: string | null | undefined,
): boolean {
  return (
    walkInBranches(me).some(({ id }) => id === saleBranchId) &&
    (!packageBranchId || packageBranchId === saleBranchId)
  );
}

export type WalkInLine = {
  itemId: string;
  packageTitle: string;
  serviceId: string;
  serviceName: string;
  /** Null: no session cap. */
  remaining: number | null;
  expiresOn: string | null;
  blocked: 'branch' | 'service' | null;
  branchName: string | null;
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function compareExpiry(a: string | null, b: string | null) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return compare(a, b);
}

/** Package lines with sessions left: usable ones first, then the soonest expiry, then the oldest
 * package. The sort is stable, so the lines of one package keep their order. */
export function walkInLines(
  packages: CustomerPackage[],
  branchId: string,
  offeredServiceIds: ReadonlySet<string>,
): WalkInLine[] {
  const blockedBy = (pkg: CustomerPackage, serviceId: string): WalkInLine['blocked'] => {
    if (pkg.branchId !== null && pkg.branchId !== branchId) return 'branch';
    return offeredServiceIds.has(serviceId) ? null : 'service';
  };
  return packages
    .filter(canUseSession)
    .flatMap((pkg) =>
      pkg.items
        .filter((item) => item.remaining === null || item.remaining > 0)
        .map((item) => ({
          createdAt: pkg.createdAt,
          line: {
            itemId: item.id,
            packageTitle: pkg.title,
            serviceId: item.serviceId,
            serviceName: item.serviceName,
            remaining: item.remaining,
            expiresOn: pkg.expiresOn,
            blocked: blockedBy(pkg, item.serviceId),
            branchName: pkg.branchName,
          },
        })),
    )
    .sort(
      (a, b) =>
        Number(a.line.blocked !== null) - Number(b.line.blocked !== null) ||
        compareExpiry(a.line.expiresOn, b.line.expiresOn) ||
        compare(a.createdAt, b.createdAt),
    )
    .map(({ line }) => line);
}

export type WalkInBody = components['schemas']['CreateWalkInDto'];

/** `''` is "not chosen" and is left out: the server then picks the performer and the room. */
export function buildWalkInBody(draft: {
  branchId: string;
  serviceId: string;
  itemId: string;
  performerUserId: string;
  resourceId: string;
  finish: WalkInBody['finish'];
}): WalkInBody {
  const { branchId, serviceId, itemId, performerUserId, resourceId, finish } = draft;
  return {
    branchId,
    serviceId,
    ...(itemId ? { customerPackageItemId: itemId } : {}),
    ...(performerUserId ? { performerUserId } : {}),
    ...(resourceId ? { resourceId } : {}),
    finish,
  };
}

const ERROR_KEYS = {
  SLOT_TAKEN: 'slotTaken',
  OUTSIDE_OPENING_HOURS: 'outsideHours',
  PERFORMER_OFF_SHIFT: 'offShift',
  PERFORMER_NOT_QUALIFIED: 'performerNotQualified',
  RESOURCE_REQUIRED: 'noResource',
  OVERLAP_OVERRIDE_DISABLED: 'overrideDisabled',
  IDEMPOTENCY_KEY_REUSED: 'keyReused',
  PACKAGE_NOT_ACTIVE: 'packageNotActive',
  PACKAGE_EXHAUSTED: 'packageExhausted',
  BRANCH_UNAVAILABLE: 'packageBranch',
  SERVICE_NOT_FOUND: 'serviceUnavailable',
} as const;
type KnownCode = keyof typeof ERROR_KEYS;
export type WalkInErrorKey =
  | (typeof ERROR_KEYS)[KnownCode]
  | 'portalDisabled'
  | 'forbidden'
  | 'notFound'
  | 'unknown'
  | 'generic';

const isKnownCode = (code: string): code is KnownCode => Object.hasOwn(ERROR_KEYS, code);

/** `unknown`: the write may have happened (no usable answer), so resend with the same key. */
export function walkInErrorKey(error: unknown): WalkInErrorKey {
  if (!(error instanceof ApiError) || error.status >= 500 || error.status < 400) return 'unknown';
  if (error.code === 'PORTAL_DISABLED') return 'portalDisabled';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  return isKnownCode(error.code) ? ERROR_KEYS[error.code] : 'generic';
}

/** Refetches after success and failure alike: a failed write may still have landed. */
export function useWalkIn() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      customerId,
      key,
      body,
    }: {
      customerId: string;
      key: string;
      body: WalkInBody;
    }) =>
      unwrap(
        session.api().POST('/customers/{id}/walk-in', {
          params: { path: { id: customerId }, header: { 'Idempotency-Key': key } },
          body,
        }),
      ),
    retry: false,
    onSettled: (_data, _error, { customerId }) => {
      void client.invalidateQueries({ queryKey: APPOINTMENTS_KEY });
      void client.invalidateQueries({ queryKey: PACKAGE_KEYS.all(customerId) });
      void client.invalidateQueries({ queryKey: ['customers', 'timeline', customerId] });
    },
  });
}
