'use client';

import {
  CUSTOMER_APP_TERMS_CURRENT_VERSION,
  customerAppTermsFor,
  type PortalSettings,
} from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import type { Me } from '@/lib/auth/use-me';
import { portalErrorKey, useUpdatePortalSettings } from '@/lib/portal/settings';

export function TermsPanel({
  settings,
  me,
  onError,
}: Readonly<{
  settings: PortalSettings;
  me: Me;
  onError: (error: unknown) => void;
}>) {
  const t = useTranslations('settings.portal.terms');
  const errors = useTranslations('settings.portal.errors');
  const id = useId();
  const { toast } = useToast();
  const save = useUpdatePortalSettings();
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopError, setStopError] = useState<unknown>(null);
  const publishedVersion = settings.termsVersion;
  const isCurrent = publishedVersion === CUSTOMER_APP_TERMS_CURRENT_VERSION;
  const published =
    publishedVersion === null ? null : customerAppTermsFor(publishedVersion, settings.displayName);
  const known = published !== null;
  const publishedDraft = published?.draft === true;
  const preview = customerAppTermsFor(CUSTOMER_APP_TERMS_CURRENT_VERSION, settings.displayName);

  const apply = (termsVersion: string | null) => {
    if (!me.isOwner || save.isPending) return;
    onError(null);
    setStopError(null);
    save.mutate(
      { settings, patch: { termsVersion } },
      {
        onSuccess: () => {
          onError(null);
          setConfirmStop(false);
          setStopError(null);
          toast({
            title: t(termsVersion === null ? 'stoppedToast' : 'publishedToast'),
          });
        },
        onError: (error) => {
          onError(error);
          if (termsVersion === null) setStopError(error);
          else setConfirmStop(false);
        },
      },
    );
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex min-w-0 flex-col gap-4 rounded-card border border-line bg-surface-raised p-4"
    >
      <div className="flex flex-col gap-1">
        <h3 className="text-lg font-semibold" id={`${id}-title`}>
          {t('title')}
        </h3>
        <p className="text-sm text-ink-muted">{t('description')}</p>
      </div>
      {publishedVersion === null ? (
        <Notice tone="warning">{t('status.unpublished')}</Notice>
      ) : known ? (
        <Notice tone="success">{t('status.published', { version: publishedVersion })}</Notice>
      ) : (
        <Notice tone="warning">{t('status.unknown', { version: publishedVersion })}</Notice>
      )}
      {preview?.draft === true ? <Notice tone="warning">{t('draftNotice')}</Notice> : null}
      {publishedDraft ? <Notice tone="warning">{t('publishedDraftNotice')}</Notice> : null}
      {preview !== null ? (
        <div className="flex flex-col gap-2">
          <h4 className="font-medium">{t('previewLabel')}</h4>
          <p className="text-sm text-ink-muted">{t('version', { version: preview.version })}</p>
          <ol
            aria-label={t('previewLabel')}
            className="flex list-decimal flex-col gap-2 pl-5 text-sm text-ink"
          >
            {preview.clauses.map((clause) => (
              <li key={clause.title}>
                <strong>{clause.title}</strong> {clause.body}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {me.isOwner ? (
        <div className="flex flex-wrap gap-3">
          {!isCurrent ? (
            <Button
              aria-busy={save.isPending || undefined}
              disabled={save.isPending}
              onClick={() => apply(CUSTOMER_APP_TERMS_CURRENT_VERSION)}
            >
              {publishedVersion === null ? t('publish') : t('publishCurrent')}
            </Button>
          ) : null}
          {publishedVersion !== null ? (
            <Button
              aria-busy={save.isPending || undefined}
              disabled={save.isPending}
              onClick={() => {
                setStopError(null);
                setConfirmStop(true);
              }}
              variant="outline"
            >
              {t('stop')}
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-ink-muted">{t('ownerOnly')}</p>
      )}
      <ConfirmDialog
        body={t('stopBody')}
        confirmLabel={t('stop')}
        error={stopError ? errors(portalErrorKey(stopError)) : null}
        onClose={() => {
          setConfirmStop(false);
          setStopError(null);
        }}
        onConfirm={() => apply(null)}
        open={confirmStop}
        pending={save.isPending}
        title={t('stopTitle')}
      />
    </section>
  );
}
