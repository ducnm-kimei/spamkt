// S3-18k; US-CUS-10; brainstorm §3.13; invariants 2, 7, 8: before/after photos. A signed URL is asked
// for only inside a handler (each one is an audited view), never by a query, and is never cached; the
// file goes to the storage slot the API issued (the one `fetch` here), and the API confirms it.
import {
  CLINICAL_ERROR_CODES,
  CLINICAL_PHOTO_MAX_BYTES,
  CLINICAL_PHOTO_TYPES,
  type ClinicalPhotoCreate,
} from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap, type ApiClient } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { CLINICAL_KEY } from '@/lib/customers/clinical';

export { CLINICAL_PHOTO_MAX_BYTES, CLINICAL_PHOTO_TYPES };

/** The file as the browser reports it; the server decides the real type from the bytes. */
export function checkPhotoFile(file: Pick<File, 'type' | 'size'>): 'ok' | 'type' | 'size' {
  if (!(CLINICAL_PHOTO_TYPES as readonly string[]).includes(file.type)) return 'type';
  return file.size > 0 && file.size <= CLINICAL_PHOTO_MAX_BYTES ? 'ok' : 'size';
}

/** The storage refused the file or could not be reached. */
export class PhotoUploadError extends Error {}

export type PhotoProblem = 'limit' | 'invalid' | 'failed';
/** The sentence of a failed upload, never the file name or a URL. */
export function photoProblem(error: unknown): PhotoProblem {
  if (!(error instanceof ApiError)) return 'failed';
  if (error.code === CLINICAL_ERROR_CODES.PHOTO_LIMIT_REACHED) return 'limit';
  if (error.code === CLINICAL_ERROR_CODES.PHOTO_INVALID || error.status === 415) return 'invalid';
  return 'failed';
}

export async function uploadClinicalPhoto(
  api: ApiClient,
  id: string,
  file: File,
  meta: Pick<ClinicalPhotoCreate, 'kind' | 'takenOn'>,
) {
  const params = { params: { path: { id } } };
  const slot = await unwrap(
    api.POST('/customers/{id}/clinical/photos/uploads', {
      ...params,
      body: { contentType: file.type as (typeof CLINICAL_PHOTO_TYPES)[number] },
    }),
  );
  // Form fields first, the file last (the storage rejects the reverse order).
  const form = new FormData();
  for (const [key, value] of Object.entries(slot.fields)) form.append(key, value);
  form.append('file', file);
  const stored = await fetch(slot.url, {
    method: 'POST',
    body: form,
    referrerPolicy: 'no-referrer',
  }).catch(() => null);
  if (!stored?.ok) throw new PhotoUploadError();
  return unwrap(
    api.POST('/customers/{id}/clinical/photos', {
      ...params,
      body: { uploadId: slot.uploadId, kind: meta.kind, takenOn: meta.takenOn ?? null },
    }),
  );
}

/** One signed URL (at most 5 minutes), one audit row: call it from a click, keep it in state. */
export async function requestPhotoUrl(api: ApiClient, id: string, photoId: string) {
  const { url } = await unwrap(
    api.POST('/customers/{id}/clinical/photos/{photoId}/url', {
      params: { path: { id, photoId } },
    }),
  );
  return url;
}

/** A photo write is not kept (gcTime 0); the record is read again once, so the list follows. */
function usePhotoWrite<T>(id: string, write: (api: ApiClient, input: T) => Promise<unknown>) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: T) => write(session.api(), input),
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: CLINICAL_KEY(id) }),
  });
}
export const useUploadClinicalPhoto = (id: string) =>
  usePhotoWrite(id, (api, input: { file: File } & Pick<ClinicalPhotoCreate, 'kind' | 'takenOn'>) =>
    uploadClinicalPhoto(api, id, input.file, input),
  );
export const useDeleteClinicalPhoto = (id: string) =>
  usePhotoWrite(id, async (api, photoId: string) => {
    const { response, error } = await api.DELETE('/customers/{id}/clinical/photos/{photoId}', {
      params: { path: { id, photoId } },
    });
    if (!response.ok) throw ApiError.fromResponse(response, error);
  });
