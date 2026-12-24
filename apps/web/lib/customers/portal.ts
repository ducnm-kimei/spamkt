'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap, type ApiClient } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const PORTAL_STAFF_KEYS = {
  status: (id: string) => ['customers', 'portal', id] as const,
} as const;

export interface PortalStatus {
  state: 'available' | 'disabled' | 'suspended';
  hasAccount: boolean;
  used: boolean;
  lastLoginAt: string | null;
  liveSessions: number;
  phones: { identityId: string; masked: string }[];
}

export interface PortalCodeBody {
  purpose: 'register' | 'reset';
  phoneIdentityId?: string;
}

export interface PortalCodeResult {
  codeId: string;
  expiresAt: string;
  masked: string;
  phoneMasked: string;
  purpose: 'register' | 'reset';
}

export function usePortalStatus(id: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: PORTAL_STAFF_KEYS.status(id),
    enabled,
    retry: false,
    queryFn: () =>
      unwrap(session.api().GET('/customers/{id}/portal', { params: { path: { id } } })),
  });
}

export function useRevokePortalSessions(id: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      unwrap(session.api().POST('/customers/{id}/portal/revoke', { params: { path: { id } } })),
    onSuccess: () => client.invalidateQueries({ queryKey: PORTAL_STAFF_KEYS.status(id) }),
  });
}

export async function issuePortalCode(
  api: ApiClient,
  id: string,
  body: PortalCodeBody,
): Promise<PortalCodeResult> {
  return unwrap(api.POST('/customers/{id}/portal/code', { params: { path: { id } }, body }));
}

export type PortalErrorKey =
  | 'noPhone'
  | 'phoneRequired'
  | 'notApplicable'
  | 'limited'
  | 'unavailable'
  | 'mismatch'
  | 'notEligible'
  | 'channelUnavailable'
  | 'codeUnavailable'
  | 'generic';

const CONFLICT_KEYS: Record<string, PortalErrorKey> = {
  PORTAL_CUSTOMER_NO_PHONE: 'noPhone',
  PORTAL_PHONE_REQUIRED: 'phoneRequired',
  PORTAL_CODE_NOT_APPLICABLE: 'notApplicable',
  PORTAL_CONFIRM_MISMATCH: 'mismatch',
  PORTAL_CONVERSATION_NOT_ELIGIBLE: 'notEligible',
  PORTAL_CHANNEL_UNAVAILABLE: 'channelUnavailable',
  PORTAL_CODE_UNAVAILABLE: 'codeUnavailable',
};

export function portalErrorKeyOf(error: unknown): PortalErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 409) return (error.code && CONFLICT_KEYS[error.code]) || 'generic';
  if (error.status === 429) return 'limited';
  if (error.status === 403 || error.status === 404) return 'unavailable';
  return 'generic';
}

export interface ConversationPortalCodeBody {
  purpose: 'register' | 'reset';
  confirmedCustomerId: string;
  phoneIdentityId?: string;
}

export interface ConversationPortalCodeResult {
  codeId: string;
  expiresAt: string;
  masked: string;
  delivery: 'sent' | 'not_sent' | 'unknown';
}

export async function issueConversationPortalCode(
  api: ApiClient,
  conversationId: string,
  body: ConversationPortalCodeBody,
): Promise<ConversationPortalCodeResult> {
  return unwrap(
    api.POST('/conversations/{id}/portal-code', { params: { path: { id: conversationId } }, body }),
  );
}

export async function revealPortalCode(
  api: ApiClient,
  customerId: string,
  codeId: string,
): Promise<{ code: string; expiresAt: string }> {
  return unwrap(
    api.POST('/customers/{id}/portal/code/{codeId}/reveal', {
      params: { path: { id: customerId, codeId } },
    }),
  );
}
