import { SHIFT_ERROR_CODES, shiftTemplateCreateSchema } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';

export type ShiftTemplate = components['schemas']['ShiftTemplateDto'];
export type ShiftTemplateList = components['schemas']['ShiftTemplateListDto'];
export type ShiftTemplateResult = components['schemas']['ShiftTemplateResultDto'];
type CreateBody = components['schemas']['CreateShiftTemplateBodyDto'];
type PutBody = components['schemas']['PutShiftTemplateBodyDto'];

export const SHIFT_TEMPLATES_PATH = '/branches/{branchId}/shift-templates';
export const SHIFT_TEMPLATE_PATH = '/branches/{branchId}/shift-templates/{id}';
export const SHIFT_TEMPLATES_SUGGESTED_PATH = '/branches/{branchId}/shift-templates/suggested';
export const SHIFT_SEGMENTS_MAX = 6;

export type SegmentDraft = { startsLocal: string; endsLocal: string };
export type TemplateDraft = { name: string; segments: SegmentDraft[] };

// Display helper only: the API checks shift.manage and its scope on every request.
export function shiftBranches(me: Pick<Me, 'permissions' | 'branches'>) {
  const scope = me.permissions['shift.manage'];
  return me.branches.filter(
    (branch) => scope && (scope.all || scope.branchIds.includes(branch.id)),
  );
}

export const segmentsToDraft = (segments: readonly SegmentDraft[]): SegmentDraft[] =>
  segments.map(({ startsLocal, endsLocal }) => ({ startsLocal, endsLocal }));

export const emptyDraft = (): TemplateDraft => ({
  name: '',
  segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
});

export function toBody(draft: TemplateDraft): CreateBody;
export function toBody(
  draft: TemplateDraft,
  version: number,
  status: 'active' | 'archived',
): PutBody;
export function toBody(draft: TemplateDraft, version?: number, status?: 'active' | 'archived') {
  const base = { name: draft.name.trim(), segments: segmentsToDraft(draft.segments) };
  return version === undefined || status === undefined ? base : { ...base, version, status };
}

export type DraftErrorKey = 'name' | 'segments';
/** First field error of the draft, or null when the shared schema accepts it. */
export function draftError(draft: TemplateDraft): DraftErrorKey | null {
  const result = shiftTemplateCreateSchema.safeParse(toBody(draft));
  if (result.success) return null;
  return result.error.issues.some((issue) => issue.path[0] === 'name') ? 'name' : 'segments';
}

export type ShiftErrorKey =
  'conflict' | 'nameTaken' | 'archived' | 'forbidden' | 'gone' | 'invalid' | 'generic';
export function shiftErrorKey(error: unknown): ShiftErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case SHIFT_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case SHIFT_ERROR_CODES.TEMPLATE_NAME_TAKEN:
      return 'nameTaken';
    case SHIFT_ERROR_CODES.TEMPLATE_ARCHIVED:
      return 'archived';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'gone';
  if (error.status === 400) return 'invalid';
  return 'generic';
}

export const warningPositions = (
  result: Partial<Pick<ShiftTemplateResult, 'warnings'>>,
): number[] =>
  [...new Set((result.warnings ?? []).map((warning) => warning.position))].sort((a, b) => a - b);

export const shiftTemplatesKey = (branchId: string) =>
  ['settings', 'shifts', 'templates', branchId] as const;

export function useShiftTemplates(branchId: string) {
  const session = useAuthSession();
  const params = { path: { branchId } };
  return useQuery({
    queryKey: shiftTemplatesKey(branchId),
    queryFn: ({ signal }) => unwrap(session.api().GET(SHIFT_TEMPLATES_PATH, { params, signal })),
  });
}

export function useSaveShiftTemplate(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id?: string; body: CreateBody | PutBody }) =>
      id
        ? unwrap(
            session.api().PUT(SHIFT_TEMPLATE_PATH, {
              params: { path: { branchId, id } },
              body: body as PutBody,
            }),
          )
        : unwrap(
            session.api().POST(SHIFT_TEMPLATES_PATH, {
              params: { path: { branchId } },
              body: body as CreateBody,
            }),
          ),
    onSuccess: () => client.invalidateQueries({ queryKey: shiftTemplatesKey(branchId) }),
    // A stale version means someone else saved first: refetch so the next try uses the new one.
    onError: (error) => {
      if (shiftErrorKey(error) === 'conflict')
        void client.invalidateQueries({ queryKey: shiftTemplatesKey(branchId) });
    },
  });
}

export function useSeedShiftTemplates(branchId: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      unwrap(
        session.api().POST(SHIFT_TEMPLATES_SUGGESTED_PATH, { params: { path: { branchId } } }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: shiftTemplatesKey(branchId) }),
  });
}
