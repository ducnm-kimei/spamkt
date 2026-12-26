'use client';
// US-CMP-26: choose, replace or remove the one image of a broadcast. The file is uploaded when
// the campaign is saved; the server checks type and size again.
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { CAMPAIGN_IMAGE_ACCEPT, imageFileError } from '@/lib/campaign/image';

export function WizardImageField({
  chosen,
  hasImage,
  onChange,
}: Readonly<{
  chosen: File | null | undefined;
  /** An image is attached now: the chosen file, or the stored one still kept. */
  hasImage: boolean;
  onChange: (image: File | null) => void;
}>) {
  const t = useTranslations('campaign.image');
  const id = useId();
  const ref = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<'imageUnsupported' | 'imageTooLarge' | null>(null);
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {hasImage ? t('replace') : t('label')}
      </label>
      <input
        ref={ref}
        id={id}
        type="file"
        accept={CAMPAIGN_IMAGE_ACCEPT}
        aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
        aria-invalid={error !== null || undefined}
        className="text-sm text-ink file:mr-3 file:rounded-control file:border file:border-line file:bg-surface-raised file:px-3 file:py-1.5"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (!file) return;
          const invalid = imageFileError(file);
          setError(invalid);
          // Cleared so that picking the same file again is seen.
          event.target.value = '';
          if (invalid === null) onChange(file);
        }}
      />
      <p id={`${id}-hint`} className="text-sm text-ink-muted">
        {chosen ? t('chosen', { name: chosen.name }) : t('hint')}
      </p>
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-sm text-danger">
          {t(error)}
        </p>
      ) : null}
      {hasImage ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => {
            setError(null);
            onChange(null);
            ref.current?.focus();
          }}
        >
          {t('remove')}
        </Button>
      ) : null}
    </div>
  );
}
