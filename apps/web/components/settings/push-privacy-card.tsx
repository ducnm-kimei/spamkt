'use client';
// S3-19g (US-PUSH-08; brainstorm §3.7; invariants 2, 3, 7): lock-screen privacy for the whole spa.
// Only tenant.settings can change it (the API checks and audits; here the switch is just locked
// otherwise). The preview is the fixed copy of the real payload: never a customer name or text.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe } from '@/lib/auth/use-me';
import { previewFor } from '@/lib/push/preferences';
import { useSetPushPrivacy } from '@/lib/push/queries';
import { useTenantProfile } from '@/lib/tenant/queries';

export function PushPrivacyCard() {
  const t = useTranslations('settings.notifications');
  const me = useMe();
  const tenant = useTenantProfile();
  const setPrivacy = useSetPushPrivacy();
  const [failed, setFailed] = useState(false);

  const privacy = tenant.data?.settings.pushPrivacy;
  const editable = me.data !== undefined && can(me.data, 'tenant.settings');
  const preview = previewFor(privacy ?? true);

  const change = (on: boolean) => {
    setFailed(false);
    setPrivacy.mutate(on, { onError: () => setFailed(true) });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('privacy')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {tenant.isError ? (
          <Notice tone="danger" live>
            {t('saveFailed')}
          </Notice>
        ) : privacy === undefined || !me.data ? (
          <Skeleton className="h-24" />
        ) : (
          <>
            <label className="flex min-h-11 items-center justify-between gap-4 py-2">
              <span>
                <b className="block font-semibold">{t('privacy')}</b>
                <span className="text-sm text-ink-muted">{t('privacyHint')}</span>
              </span>
              <input
                type="checkbox"
                className="size-[18px] shrink-0 accent-brand disabled:opacity-50"
                checked={privacy}
                disabled={!editable || setPrivacy.isPending}
                onChange={(e) => change(e.target.checked)}
              />
            </label>
            {editable ? null : <p className="text-sm text-ink-muted">{t('privacyOwnerOnly')}</p>}
            {failed ? (
              <Notice tone="danger" live>
                {t('saveFailed')}
              </Notice>
            ) : null}
            <div
              role="group"
              aria-label={t('preview')}
              className="flex flex-col gap-1 rounded-control border border-line bg-surface p-3"
            >
              <p className="m-0 text-sm">
                <b className="font-semibold">
                  {'titleKey' in preview ? t(preview.titleKey) : preview.title}
                </b>{' '}
                <span className="text-ink-muted">{t('previewNow')}</span>
              </p>
              <p className="m-0 text-sm text-ink-muted">{preview.body}</p>
            </div>
            {privacy ? null : <p className="text-xs text-ink-muted">{t('previewNoContent')}</p>}
          </>
        )}
      </CardContent>
    </Card>
  );
}
