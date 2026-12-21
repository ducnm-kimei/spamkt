'use client';

import { LOGO_CONTENT_TYPES, SERVICE_PACKAGE_IMAGE_MAX_BYTES } from '@spamkt/shared';
import { useId, useRef, useState } from 'react';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';

export interface EntityImageLabels {
  title: string;
  hint: string;
  upload: string;
  choose: string;
  replace: string;
  remove: string;
  uploading: string;
  removeTitle: string;
  removeBody: string;
  saved: string;
  removed: string;
  noPreview: string;
  type: string;
  size: string;
}

export function imageLabels(t: (key: keyof EntityImageLabels) => string): EntityImageLabels {
  return {
    title: t('title'),
    hint: t('hint'),
    upload: t('upload'),
    choose: t('choose'),
    replace: t('replace'),
    remove: t('remove'),
    uploading: t('uploading'),
    removeTitle: t('removeTitle'),
    removeBody: t('removeBody'),
    saved: t('saved'),
    removed: t('removed'),
    noPreview: t('noPreview'),
    type: t('type'),
    size: t('size'),
  };
}

export function EntityImageField<T>({
  name,
  imageUrl,
  hasImage,
  disabled,
  labels,
  upload,
  remove,
  describeError,
  onChanged,
  onError,
}: Readonly<{
  name: string;
  imageUrl: string | null;
  hasImage: boolean;
  disabled: boolean;
  labels: EntityImageLabels;
  upload: (file: File) => Promise<T>;
  remove: () => Promise<T>;
  describeError: (error: unknown) => { message: string; conflict: boolean };
  onChanged: (next: T) => void;
  onError: (error: unknown) => void;
}>) {
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const { toast } = useToast();
  const [pending, setPending] = useState<'upload' | 'remove' | null>(null);
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = disabled || pending !== null;
  const failed = (error: unknown) => {
    const described = describeError(error);
    setProblem(described.message);
    if (described.conflict) onError(error);
  };
  const choose = async (file: File | undefined) => {
    if (!file || busy) return;
    if (!(LOGO_CONTENT_TYPES as readonly string[]).includes(file.type)) {
      setProblem(labels.type);
      return;
    }
    if (file.size === 0 || file.size > SERVICE_PACKAGE_IMAGE_MAX_BYTES) {
      setProblem(labels.size);
      return;
    }
    setProblem(null);
    setPending('upload');
    try {
      const next = await upload(file);
      toast({ title: labels.saved });
      onChanged(next);
    } catch (error) {
      failed(error);
    } finally {
      setPending(null);
    }
  };
  const confirmRemove = async () => {
    if (busy) return;
    setProblem(null);
    setPending('remove');
    try {
      const next = await remove();
      setRemoving(false);
      toast({ title: labels.removed });
      onChanged(next);
    } catch (error) {
      failed(error);
    } finally {
      setPending(null);
    }
  };
  return (
    <section aria-label={labels.title} className="flex min-w-0 flex-col gap-2">
      <h4 className="text-sm font-medium">{labels.title}</h4>
      {imageUrl ? (
        <img
          src={imageUrl}
          alt={name}
          className="aspect-video w-48 rounded-control border border-line object-cover"
        />
      ) : null}
      {hasImage && !imageUrl ? <p className="text-sm text-ink-muted">{labels.noPreview}</p> : null}
      <p id={`${id}-hint`} className="text-sm text-ink-muted">
        {labels.hint}
      </p>
      <input
        ref={input}
        type="file"
        accept={LOGO_CONTENT_TYPES.join(',')}
        aria-label={labels.upload}
        aria-describedby={`${id}-hint`}
        className="sr-only"
        disabled={busy}
        onChange={(event) => {
          void choose(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          className="min-h-11"
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          {pending === 'upload' ? labels.uploading : hasImage ? labels.replace : labels.choose}
        </Button>
        {hasImage ? (
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            disabled={busy}
            onClick={() => {
              setProblem(null);
              setRemoving(true);
            }}
          >
            {labels.remove}
          </Button>
        ) : null}
      </div>
      {problem && !removing ? <FormError id={`${id}-error`}>{problem}</FormError> : null}
      <ConfirmDialog
        open={removing}
        title={labels.removeTitle}
        body={labels.removeBody}
        confirmLabel={labels.remove}
        pending={pending !== null}
        error={removing && problem ? problem : null}
        onConfirm={() => void confirmRemove()}
        onClose={() => {
          setRemoving(false);
          setProblem(null);
        }}
      />
    </section>
  );
}
