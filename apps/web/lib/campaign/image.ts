'use client';
// US-CMP-26: the image of a broadcast campaign (checks, upload, signed link, local preview).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { CAMPAIGN_IMAGE_MIME_TYPES, MAX_CAMPAIGN_IMAGE_BYTES } from '@spamkt/shared';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';

export const CAMPAIGN_IMAGE_ACCEPT = CAMPAIGN_IMAGE_MIME_TYPES.join(',');

/** A quick check before upload; the server checks the content again. */
export function imageFileError(file: File): 'imageUnsupported' | 'imageTooLarge' | null {
  if (!(CAMPAIGN_IMAGE_MIME_TYPES as readonly string[]).includes(file.type))
    return 'imageUnsupported';
  return file.size > MAX_CAMPAIGN_IMAGE_BYTES ? 'imageTooLarge' : null;
}

export function useUploadCampaignImage() {
  const session = useAuthSession();
  return useMutation({
    mutationFn: ({ branchId, file }: { branchId: string; file: File }) =>
      unwrap(
        session.api().POST('/campaigns/images', {
          params: { query: { branchId } },
          headers: { 'Content-Type': file.type },
          body: file as unknown as string,
          bodySerializer: (body) => body as never,
        }),
      ),
  });
}

/** The signed link lives 5 minutes; `version` reloads it after the image was replaced. Its own key:
 * under the campaigns key every campaign.changed would sign a new link and download it again. */
export function useCampaignImageUrl(id: string | undefined, version: number, enabled: boolean) {
  const session = useAuthSession();
  const query = useQuery({
    queryKey: ['campaign-image', id, version],
    enabled: enabled && id !== undefined,
    retry: false,
    staleTime: 240_000,
    refetchInterval: 240_000,
    queryFn: ({ signal }) =>
      unwrap(session.api().GET('/campaigns/{id}/image', { params: { path: { id: id! } }, signal })),
  });
  return {
    url: enabled ? (query.data?.url ?? null) : null,
    failed: enabled && query.isError,
  };
}

/** A local preview URL of a chosen file, revoked when the choice changes. */
export function useObjectUrl(file: File | null | undefined): string | null {
  const [preview, setPreview] = useState<{ file: File; url: string } | null>(null);
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return file && preview?.file === file ? preview.url : null;
}
