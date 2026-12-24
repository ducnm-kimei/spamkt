'use client';

import { LOGO_CONTENT_TYPES, SERVICE_PACKAGE_IMAGE_MAX_BYTES } from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import {
  invalidatePackageCatalog,
  packageErrorKey,
  type PackageErrorKey,
  type ServicePackageDto,
} from '@/lib/booking/package-catalog';
import { AssetStorageError } from '@/lib/portal/settings';

function useUploadPackageImage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, file, version }: { id: string; file: File; version: number }) => {
      const api = session.api();
      const slot = await unwrap(
        api.POST('/service-packages/image-uploads', {
          body: { contentType: file.type as (typeof LOGO_CONTENT_TYPES)[number] },
        }),
      );
      const form = new FormData();
      for (const [key, value] of Object.entries(slot.fields)) form.append(key, value);
      form.append('file', file);
      const stored = await fetch(slot.url, { method: 'POST', body: form }).catch(() => null);
      if (!stored?.ok) throw new AssetStorageError();
      return unwrap(
        api.POST('/service-packages/{id}/image', {
          params: { path: { id } },
          body: { uploadKey: slot.uploadKey, version },
        }),
      );
    },
    onSuccess: () => invalidatePackageCatalog(client),
  });
}

function useRemovePackageImage() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) =>
      unwrap(
        session.api().POST('/service-packages/{id}/image/remove', {
          params: { path: { id } },
          body: { version },
        }),
      ),
    onSuccess: () => invalidatePackageCatalog(client),
  });
}

export function PackageImageField({
  pkg,
  disabled,
  onChanged,
  onError,
}: Readonly<{
  pkg: ServicePackageDto;
  disabled: boolean;
  onChanged: (pkg: ServicePackageDto) => void;
  onError: (error: unknown) => void;
}>) {
  const t = useTranslations('settings.booking.packages.image');
  const packages = useTranslations('settings.booking.packages');
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const { toast } = useToast();
  const upload = useUploadPackageImage();
  const remove = useRemovePackageImage();
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<'type' | 'size' | PackageErrorKey | null>(null);
  const pending = upload.isPending || remove.isPending;
  const failed = (error: unknown) => {
    const key = packageErrorKey(error);
    setProblem(key);
    if (key === 'conflict') onError(error);
  };
  const message = (key: NonNullable<typeof problem>) =>
    key === 'type' || key === 'size' ? t(key) : packages(`errors.${key}`);
  const choose = (file: File | undefined) => {
    if (!file || disabled || pending) return;
    if (!(LOGO_CONTENT_TYPES as readonly string[]).includes(file.type)) return setProblem('type');
    if (file.size === 0 || file.size > SERVICE_PACKAGE_IMAGE_MAX_BYTES) return setProblem('size');
    setProblem(null);
    upload.mutate(
      { id: pkg.id, file, version: pkg.version },
      {
        onSuccess: (updated) => {
          toast({ title: t('saved') });
          onChanged(updated);
        },
        onError: failed,
      },
    );
  };
  return (
    <section aria-label={t('title')} className="flex min-w-0 flex-col gap-2">
      <h4 className="text-sm font-medium">{t('title')}</h4>
      {pkg.imageUrl ? (
        <img
          src={pkg.imageUrl}
          alt={pkg.name}
          className="aspect-video w-48 rounded-control border border-line object-cover"
        />
      ) : null}
      {pkg.hasImage && !pkg.imageUrl ? (
        <p className="text-sm text-ink-muted">{t('noPreview')}</p>
      ) : null}
      <p id={`${id}-hint`} className="text-sm text-ink-muted">
        {t('hint')}
      </p>
      <input
        ref={input}
        type="file"
        accept={LOGO_CONTENT_TYPES.join(',')}
        aria-label={t('upload')}
        aria-describedby={`${id}-hint`}
        className="sr-only"
        disabled={disabled || pending}
        onChange={(e) => {
          choose(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || pending}
          onClick={() => input.current?.click()}
        >
          {t(upload.isPending ? 'uploading' : pkg.hasImage ? 'replace' : 'choose')}
        </Button>
        {pkg.hasImage ? (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || pending}
            onClick={() => {
              setProblem(null);
              setRemoving(true);
            }}
          >
            {t('remove')}
          </Button>
        ) : null}
      </div>
      {problem && !removing ? <FormError id={`${id}-error`}>{message(problem)}</FormError> : null}
      <ConfirmDialog
        open={removing}
        title={t('removeTitle')}
        body={t('removeBody')}
        confirmLabel={t('remove')}
        pending={pending}
        error={removing && problem ? message(problem) : null}
        onConfirm={() => {
          if (disabled || pending) return;
          setProblem(null);
          remove.mutate(
            { id: pkg.id, version: pkg.version },
            {
              onSuccess: (updated) => {
                setRemoving(false);
                toast({ title: t('removed') });
                onChanged(updated);
              },
              onError: failed,
            },
          );
        }}
        onClose={() => {
          setRemoving(false);
          setProblem(null);
        }}
      />
    </section>
  );
}
