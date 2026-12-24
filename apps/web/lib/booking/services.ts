import { LOGO_CONTENT_TYPES } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { putToSlot } from '@/lib/portal/image-upload';

export const SERVICES_KEY = ['settings', 'booking', 'services'] as const;
type Service = components['schemas']['BookingServiceDto'];
type CreateBody = components['schemas']['CreateBookingServiceBodyDto'];
type UpdateBody = components['schemas']['UpdateBookingServiceBodyDto'];

export function useServices() {
  const session = useAuthSession();
  return useQuery({
    queryKey: SERVICES_KEY,
    queryFn: async () => {
      const data = await unwrap(
        session.api().GET('/services', { params: { query: { includeArchived: 'true' } } }),
      );
      return data.items;
    },
  });
}

export function useUpdateService() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string } & UpdateBody) =>
      unwrap(session.api().PATCH('/services/{id}', { params: { path: { id } }, body })),
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: SERVICES_KEY }),
        client.invalidateQueries({ queryKey: ['settings', 'booking', 'branch-services'] }),
      ]),
  });
}

export function useCreateService() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateBody) => unwrap(session.api().POST('/services', { body })),
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: SERVICES_KEY }),
        client.invalidateQueries({ queryKey: ['settings', 'booking', 'branch-services'] }),
      ]),
  });
}

export function useUploadServiceImage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, file, version }: { id: string; file: File; version: number }) => {
      const api = session.api();
      const slot = await unwrap(
        api.POST('/services/image-uploads', {
          body: { contentType: file.type as (typeof LOGO_CONTENT_TYPES)[number] },
        }),
      );
      await putToSlot(slot, file);
      return unwrap(
        api.POST('/services/{id}/image', {
          params: { path: { id } },
          body: { uploadKey: slot.uploadKey, version },
        }),
      );
    },
    onSuccess: () => client.invalidateQueries({ queryKey: SERVICES_KEY }),
  });
}

export function useRemoveServiceImage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) =>
      unwrap(
        session.api().POST('/services/{id}/image/remove', {
          params: { path: { id } },
          body: { version },
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: SERVICES_KEY }),
  });
}

export function serviceDraft(service?: Service) {
  return {
    name: service?.name ?? '',
    category: service?.category ?? '',
    description: service?.description ?? '',
    duration: String(service?.durationMinutes ?? 60),
    cleanup: String(service?.cleanupMinutes ?? 0),
    price: service?.priceVnd == null ? '' : String(service.priceVnd),
    requiresDoctor: service?.requiresDoctor ?? false,
    resourceKind: service?.resourceKind ?? ('' as const),
    sortOrder: String(service?.sortOrder ?? 0),
  };
}

export function createBody(draft: ReturnType<typeof serviceDraft>) {
  return {
    name: draft.name.trim(),
    category: draft.category.trim() || null,
    description: draft.description.trim() || null,
    durationMinutes: Number(draft.duration),
    cleanupMinutes: Number(draft.cleanup),
    priceVnd: draft.price === '' ? null : Number(draft.price),
    requiresDoctor: draft.requiresDoctor,
    resourceKind: draft.resourceKind || null,
    sortOrder: Number(draft.sortOrder),
  } satisfies CreateBody;
}

export function updateBody(
  draft: ReturnType<typeof serviceDraft>,
  service: Service,
): UpdateBody | null {
  const changes = Object.entries(createBody(draft)).filter(
    ([key, value]) => value !== service[key as keyof Service],
  );
  return changes.length ? { version: service.version, ...Object.fromEntries(changes) } : null;
}

export function formatVnd(n: number | null): string {
  return n === null ? '' : new Intl.NumberFormat('vi-VN').format(n) + 'đ';
}
