import {
  SERVICE_PACKAGE_ERROR_CODES,
  type ServicePackageCreate,
  type ServicePackageUpdate,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { BOOKING_KEYS } from '@/lib/booking/access';
import { AssetStorageError, PORTAL_KEYS } from '@/lib/portal/settings';

export type ServicePackageDto =
  operations['listServicePackages']['responses'][200]['content']['application/json']['items'][number];

export const PACKAGE_CATALOG_KEY = [...BOOKING_KEYS.all, 'service-packages'] as const;

export function usePackageCatalog() {
  const session = useAuthSession();
  return useQuery({
    queryKey: PACKAGE_CATALOG_KEY,
    queryFn: async () => {
      const data = await unwrap(
        session.api().GET('/service-packages', { params: { query: { includeArchived: 'true' } } }),
      );
      return data.items;
    },
  });
}

export function invalidatePackageCatalog(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: PACKAGE_CATALOG_KEY }),
    client.invalidateQueries({ queryKey: PORTAL_KEYS.view }),
  ]);
}

export function useCreatePackage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ServicePackageCreate) =>
      unwrap(session.api().POST('/service-packages', { body })),
    onSuccess: () => invalidatePackageCatalog(client),
  });
}

export function useUpdatePackage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string } & ServicePackageUpdate) =>
      unwrap(session.api().PATCH('/service-packages/{id}', { params: { path: { id } }, body })),
    onSuccess: () => invalidatePackageCatalog(client),
  });
}

export type PackageErrorKey =
  | 'conflict'
  | 'nameTaken'
  | 'limit'
  | 'archived'
  | 'serviceInvalid'
  | 'imageInvalid'
  | 'imageNotUploaded'
  | 'upload'
  | 'forbidden'
  | 'gone'
  | 'invalid'
  | 'generic';

export function packageErrorKey(error: unknown): PackageErrorKey {
  if (error instanceof AssetStorageError) return 'upload';
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case SERVICE_PACKAGE_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case SERVICE_PACKAGE_ERROR_CODES.SERVICE_PACKAGE_NAME_TAKEN:
      return 'nameTaken';
    case SERVICE_PACKAGE_ERROR_CODES.SERVICE_PACKAGE_LIMIT_REACHED:
      return 'limit';
    case SERVICE_PACKAGE_ERROR_CODES.SERVICE_PACKAGE_ARCHIVED:
      return 'archived';
    case SERVICE_PACKAGE_ERROR_CODES.SERVICE_PACKAGE_SERVICE_INVALID:
      return 'serviceInvalid';
    case SERVICE_PACKAGE_ERROR_CODES.SERVICE_PACKAGE_IMAGE_INVALID:
      return 'imageInvalid';
    case SERVICE_PACKAGE_ERROR_CODES.SERVICE_PACKAGE_IMAGE_NOT_UPLOADED:
      return 'imageNotUploaded';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'gone';
  if (error.status === 400 || error.status === 422) return 'invalid';
  return 'generic';
}

export interface PackageDraft {
  name: string;
  description: string;
  price: string;
  items: { serviceId: string; sessions: string }[];
  kind?: 'sessions' | 'time';
  validDays?: string;
}

export function packageDraft(pkg?: ServicePackageDto): PackageDraft {
  return {
    name: pkg?.name ?? '',
    description: pkg?.description ?? '',
    price: pkg?.referencePriceVnd == null ? '' : String(pkg.referencePriceVnd),
    items: pkg
      ? pkg.items.map((item) => ({
          serviceId: item.serviceId,
          sessions: item.sessionsIncluded === null ? '' : String(item.sessionsIncluded),
        }))
      : [{ serviceId: '', sessions: '1' }],
    kind: pkg?.kind ?? 'sessions',
    validDays: pkg?.validDays == null ? '' : String(pkg.validDays),
  };
}

export function createBody(draft: PackageDraft) {
  const time = draft.kind === 'time';
  const validDays = draft.validDays?.trim() ? Number(draft.validDays) : null;
  return {
    name: draft.name.trim(),
    description: draft.description.trim() || null,
    referencePriceVnd: draft.price.trim() === '' ? null : Number(draft.price),
    items: draft.items.map((item) => ({
      serviceId: item.serviceId,
      sessionsIncluded: time ? null : Number(item.sessions),
    })),
    ...(time ? { kind: 'time' as const } : {}),
    ...(time || validDays !== null ? { validDays } : {}),
  };
}

const itemsChanged = (body: ReturnType<typeof createBody>, pkg: ServicePackageDto) =>
  body.items.length !== pkg.items.length ||
  body.items.some(
    (item, index) =>
      item.serviceId !== pkg.items[index]!.serviceId ||
      item.sessionsIncluded !== pkg.items[index]!.sessionsIncluded,
  );

export function updateBody(
  draft: PackageDraft,
  pkg: ServicePackageDto,
): ServicePackageUpdate | null {
  const body = createBody(draft);
  const changes: Partial<Omit<ServicePackageUpdate, 'version'>> = {};
  if (body.name !== pkg.name) changes.name = body.name;
  if (body.description !== pkg.description) changes.description = body.description;
  if (body.referencePriceVnd !== pkg.referencePriceVnd)
    changes.referencePriceVnd = body.referencePriceVnd;
  if (itemsChanged(body, pkg)) changes.items = body.items;
  if ((body.validDays ?? null) !== pkg.validDays) changes.validDays = body.validDays ?? null;
  return Object.keys(changes).length ? { version: pkg.version, ...changes } : null;
}

export function itemsLabel(
  items: { serviceName: string; sessionsIncluded: number | null }[],
  fmt: (item: { name: string; count: number }) => string,
  unlimited: (name: string) => string,
): string {
  return items
    .map((item) =>
      item.sessionsIncluded === null
        ? unlimited(item.serviceName)
        : fmt({ name: item.serviceName, count: item.sessionsIncluded }),
    )
    .join(' · ');
}
