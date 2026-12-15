import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

export type SkillDraft = components['schemas']['PutStaffSkillsBodyDto'];
export type Staff = components['schemas']['StaffSkillsEntryDto'];
type Service = Pick<components['schemas']['BookingServiceDto'], 'id' | 'requiresDoctor'>;

export type SkillsFilter = {
  query: string;
  status: 'all' | 'missing' | 'active';
  doctor: 'all' | 'doctor' | 'nonDoctor';
};

export const EMPTY_SKILLS_FILTER: SkillsFilter = { query: '', status: 'all', doctor: 'all' };

export function isSkillsFilterActive(filter: SkillsFilter): boolean {
  return filter.query.trim() !== '' || filter.status !== 'all' || filter.doctor !== 'all';
}

export function matchesStaff(
  person: Pick<Staff, 'displayName' | 'isDoctor' | 'status' | 'serviceIds'>,
  services: readonly { id: string; name: string }[],
  filter: SkillsFilter,
): boolean {
  const query = filter.query.trim().toLocaleLowerCase('vi');
  if (query) {
    const nameMatches = person.displayName.toLocaleLowerCase('vi').includes(query);
    const serviceMatches = services.some(
      (service) =>
        person.serviceIds.includes(service.id) &&
        service.name.toLocaleLowerCase('vi').includes(query),
    );
    if (!nameMatches && !serviceMatches) return false;
  }
  if (filter.status === 'active') {
    if ((person.status ?? 'active') !== 'active') return false;
  } else if (filter.status === 'missing') {
    if (services.some((service) => person.serviceIds.includes(service.id))) return false;
  }
  if (filter.doctor === 'doctor' && !person.isDoctor) return false;
  if (filter.doctor === 'nonDoctor' && person.isDoctor) return false;
  return true;
}

export function splitMatches(text: string, query: string): { text: string; match: boolean }[] {
  const needle = query.trim().toLocaleLowerCase('vi');
  const lower = text.toLocaleLowerCase('vi');
  if (!needle || lower.length !== text.length) return [{ text, match: false }];
  const pieces: { text: string; match: boolean }[] = [];
  let cursor = 0;
  for (;;) {
    const found = lower.indexOf(needle, cursor);
    if (found === -1) break;
    if (found > cursor) pieces.push({ text: text.slice(cursor, found), match: false });
    pieces.push({ text: text.slice(found, found + needle.length), match: true });
    cursor = found + needle.length;
  }
  if (cursor < text.length) pieces.push({ text: text.slice(cursor), match: false });
  return pieces.length > 0 ? pieces : [{ text, match: false }];
}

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
