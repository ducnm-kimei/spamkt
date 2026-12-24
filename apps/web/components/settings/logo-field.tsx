'use client';
// Spa logo (US-TEN-08). Upload in three steps, all checked by the API as well:
//   1. POST /tenant/logo-upload {contentType} -> a one-time storage slot (url, form fields, key);
//   2. the browser POSTs the file straight to that slot (object storage in Vietnam, not the API);
//   3. POST /tenant/logo {key} attaches it; the API re-checks type and size (LOGO_INVALID).
// The type and size are also checked here so a wrong file fails before any upload.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { TENANT_KEY } from './tenant-form';

const TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
type LogoType = (typeof TYPES)[number];
const MAX_BYTES = 1024 * 1024;

// The message is only the kind: never a URL, a signed field or a key.
class UploadError extends Error {
  constructor(readonly kind: 'unreachable' | 'rejected' | 'storageServer') {
    super(kind);
  }
}

type Problem =
  | 'type'
  | 'size'
  | 'invalid'
  | 'unreachable'
  | 'rejected'
  | 'storageServer'
  | 'storageDown'
  | 'generic';

export function LogoField() {
  const t = useTranslations('settings.logo');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const input = useRef<HTMLInputElement>(null);
  const hint = useId();
  const [problem, setProblem] = useState<Problem | null>(null);
  const [removing, setRemoving] = useState(false);

  const tenant = useQuery({
    queryKey: TENANT_KEY,
    queryFn: () => unwrap(session.api().GET('/tenant')),
  });

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const api = session.api();
      const slot = await unwrap(
        api.POST('/tenant/logo-upload', { body: { contentType: file.type as LogoType } }),
      );
      // Form fields first, the file last (the storage rejects the reverse order).
      const form = new FormData();
      for (const [key, value] of Object.entries(slot.fields)) form.append(key, value);
      form.append('file', file);
      const stored = await fetch(slot.url, { method: 'POST', body: form }).catch(() => null);
      if (!stored) throw new UploadError('unreachable');
      if (!stored.ok) throw new UploadError(stored.status >= 500 ? 'storageServer' : 'rejected');
      return unwrap(api.POST('/tenant/logo', { body: { key: slot.key } }));
    },
    onSuccess: (data) => {
      client.setQueryData(TENANT_KEY, data);
      toast({ title: t('saved') });
    },
    onError: (error) => {
      if (error instanceof UploadError) setProblem(error.kind);
      else if (error instanceof ApiError && error.code === 'LOGO_INVALID') setProblem('invalid');
      else if (error instanceof ApiError && error.code === 'STORAGE_UNAVAILABLE')
        setProblem('storageDown');
      else setProblem('generic');
    },
  });

  const remove = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await session.api().DELETE('/tenant/logo');
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: (data) => {
      client.setQueryData(TENANT_KEY, data);
      setRemoving(false);
      toast({ title: t('removed') });
    },
  });

  const choose = (file: File | undefined) => {
    if (!file) return;
    if (!(TYPES as readonly string[]).includes(file.type)) return setProblem('type');
    if (file.size > MAX_BYTES || file.size === 0) return setProblem('size');
    setProblem(null);
    upload.mutate(file);
  };

  const logoUrl = tenant.data?.logoUrl ?? null;
  return (
    <section aria-label={t('title')} className="flex flex-col gap-3">
      <h3 className="text-lg font-semibold">{t('title')}</h3>
      {logoUrl ? (
        // A plain <img>: a short-lived signed URL of the tenant's own logo, nothing to optimise.
        <img
          src={logoUrl}
          alt={t('alt')}
          className="size-20 rounded-md border border-line object-contain"
        />
      ) : (
        <p className="text-sm text-ink-muted">{t('none')}</p>
      )}
      <input
        ref={input}
        type="file"
        accept={TYPES.join(',')}
        aria-label={t('choose')}
        aria-describedby={hint}
        className="sr-only"
        onChange={(e) => {
          choose(e.target.files?.[0]);
          e.target.value = ''; // the same file can be chosen again after a failure
        }}
      />
      <p id={hint} className="text-sm text-ink-muted">
        {t('hint')}
      </p>
      <p className="text-sm text-ink-muted">{t('reinstallNote')}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          aria-disabled={upload.isPending}
          onClick={() => input.current?.click()}
        >
          {upload.isPending ? t('uploading') : logoUrl ? t('replace') : t('choose')}
        </Button>
        {logoUrl ? (
          <Button variant="outline" onClick={() => setRemoving(true)}>
            {t('remove')}
          </Button>
        ) : null}
      </div>
      {problem ? <FormError id="logo-error">{t(`errors.${problem}`)}</FormError> : null}
      <ConfirmDialog
        open={removing}
        title={t('removeTitle')}
        body={t('removeBody')}
        confirmLabel={t('remove')}
        pending={remove.isPending}
        error={remove.isError ? t('errors.generic') : null}
        onConfirm={() => remove.mutate()}
        onClose={() => {
          setRemoving(false);
          remove.reset();
        }}
      />
    </section>
  );
}
