'use client';

import { LOGO_CONTENT_TYPES, PORTAL_ASSET_MAX_BYTES, type PortalAssetKind } from '@spamkt/shared';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import {
  AssetStorageError,
  portalErrorKey,
  useRemovePortalAsset,
  useUploadPortalAsset,
} from '@/lib/portal/settings';

export function AssetField({
  kind,
  url,
  version,
  disabled,
  readOnly = false,
  onError,
}: Readonly<{
  kind: PortalAssetKind;
  url: string | null;
  version: number;
  disabled: boolean;
  readOnly?: boolean;
  onError?: (error: unknown) => void;
}>) {
  const t = useTranslations('settings.portal.assets');
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const { toast } = useToast();
  const upload = useUploadPortalAsset();
  const remove = useRemovePortalAsset();
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<
    'type' | 'size' | 'upload' | 'assetInvalid' | 'notSaved' | 'generic' | null
  >(null);
  const pending = upload.isPending || remove.isPending;
  const failed = (error: unknown) => {
    const key = portalErrorKey(error);
    setProblem(
      error instanceof AssetStorageError || key === 'notUploaded'
        ? 'upload'
        : key === 'assetInvalid' || key === 'notSaved'
          ? key
          : 'generic',
    );
    if (key === 'conflict') onError?.(error);
  };
  const choose = (file: File | undefined) => {
    if (!file || disabled || pending) return;
    if (!(LOGO_CONTENT_TYPES as readonly string[]).includes(file.type)) return setProblem('type');
    if (file.size === 0 || file.size > PORTAL_ASSET_MAX_BYTES[kind]) return setProblem('size');
    setProblem(null);
    upload.mutate(
      { kind, file, version },
      {
        onSuccess: () => toast({ title: t('saved') }),
        onError: failed,
      },
    );
  };
  return (
    <section aria-label={t(kind)} className="flex flex-col gap-3">
      <h4 className="font-semibold">{t(kind)}</h4>
      {url ? (
        <img
          src={url}
          alt={t(kind)}
          className={
            kind === 'logo'
              ? 'size-20 rounded-control border border-line object-contain'
              : 'aspect-video w-48 rounded-control border border-line object-cover'
          }
        />
      ) : null}
      <p id={`${id}-hint`} className="text-sm text-ink-muted">
        {t(readOnly ? 'readOnly' : kind === 'logo' ? 'hintLogo' : 'hintCover')}
      </p>
      {!readOnly && (!disabled || version === 0) ? (
        <>
          <input
            ref={input}
            type="file"
            accept={LOGO_CONTENT_TYPES.join(',')}
            aria-label={t('choose')}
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
              disabled={disabled || pending}
              onClick={() => input.current?.click()}
            >
              {t(upload.isPending ? 'uploading' : url ? 'replace' : 'choose')}
            </Button>
            {url ? (
              <Button
                variant="outline"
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
        </>
      ) : null}
      {problem && !removing ? (
        <FormError id={`${id}-error`}>{t(`errors.${problem}`)}</FormError>
      ) : null}
      <ConfirmDialog
        open={removing}
        title={t('removeTitle')}
        body={t('removeBody')}
        confirmLabel={t('remove')}
        pending={pending}
        error={removing && problem ? t(`errors.${problem}`) : null}
        onConfirm={() => {
          if (disabled || pending) return;
          setProblem(null);
          remove.mutate(
            { kind, version },
            {
              onSuccess: () => {
                setRemoving(false);
                toast({ title: t('removed') });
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
