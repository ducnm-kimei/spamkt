import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

export type SkillDraft = components['schemas']['PutStaffSkillsBodyDto'];
type Service = Pick<components['schemas']['BookingServiceDto'], 'id' | 'requiresDoctor'>;

export const skillsKey = (branchId: string) =>
  ['settings', 'booking', 'staff-skills', branchId] as const;

export function useStaffSkills(branchId: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: skillsKey(branchId),
    queryFn: async ({ signal }) => {
      const data = await unwrap(
        session.api().GET('/branches/{branchId}/staff-skills', {
          params: { path: { branchId } },
          signal,
        }),
      );
      return data.items;
    },
  });
}

export function usePutStaffSkills(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, ...body }: SkillDraft & { userId: string }) =>
      unwrap(
        session.api().PUT('/branches/{branchId}/staff-skills/{userId}', {
          params: { path: { branchId, userId } },
          body,
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: skillsKey(branchId) }),
  });
}

export function nextSkillDraft(
  draft: SkillDraft,
  patch: Partial<SkillDraft>,
  services: readonly Service[],
): SkillDraft {
  const next = { ...draft, ...patch };
  const doctorOnly = new Set(services.filter((s) => s.requiresDoctor).map((s) => s.id));
  return {
    ...next,
    serviceIds: [...new Set(next.serviceIds)].filter((id) => next.isDoctor || !doctorOnly.has(id)),
  };
}
