'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import {
  PORTAL_KEYS,
  portalErrorKey,
  usePortalSettingsQuery,
  useUpdatePortalSettings,
} from '@/lib/portal/settings';
import { BrandForm } from './brand-form';

export function PortalSettingsPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'portal.settings')) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/app-khach-hang">
      <PortalSettings me={me.data} />
    </SettingsFrame>
  );
}

function PortalSettings({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('settings.portal');
  const query = usePortalSettingsQuery(can(me, 'portal.settings'));
  const save = useUpdatePortalSettings();
  const client = useQueryClient();
  const { toast } = useToast();
  const [link, setLink] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [formReset, setFormReset] = useState(0);
  useEffect(() => {
    setLink(`${window.location.origin}/khach/`);
  }, []);
  const settings = query.data?.settings;
  const key = query.isError ? portalErrorKey(query.error) : null;
  const isAll = me.permissions['portal.settings']?.all === true;
  const handleError = (failure: unknown) => {
    // Reset drafts only after a conflict has reloaded the current server values.
    setError(failure);
    if (portalErrorKey(failure) === 'conflict')
      void client
        .invalidateQueries({ queryKey: PORTAL_KEYS.view })
        .then(() => setFormReset((value) => value + 1));
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      toast({ title: t('copied') });
    } catch {
      toast({ title: t('copyFailed'), kind: 'error' });
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {query.isPending ? (
        <Skeleton role="status" aria-label={t('loading')} className="h-40" />
      ) : null}
      {key === 'disabled' ? <Notice>{t('errors.disabled')}</Notice> : null}
      {query.isError && key !== 'disabled' ? (
        <Notice tone="danger" live>
          <p>{t(`errors.${key ?? 'generic'}`)}</p>
          <Button variant="outline" onClick={() => void query.refetch()}>
            {t('retry')}
          </Button>
        </Notice>
      ) : null}
      {settings && !query.isError ? (
        <>
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-4">
                <CardTitle as="h2">{t('title')}</CardTitle>
                <Button
                  role="switch"
                  aria-label={t('title')}
                  aria-checked={settings.enabled}
                  aria-disabled={!isAll || save.isPending}
                  aria-busy={save.isPending || undefined}
                  onClick={() => {
                    if (!isAll || save.isPending) return;
                    setError(null);
                    save.mutate(
                      { settings, patch: { enabled: !settings.enabled } },
                      {
                        onSuccess: () => toast({ title: t('saved') }),
                        onError: handleError,
                      },
                    );
                  }}
                >
                  {t(settings.enabled ? 'toggle.on' : 'toggle.off')}
                </Button>
              </div>
              <p className="text-sm text-ink-muted">{t('description')}</p>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm">{t('link')}</span>
                <span className="min-w-0 break-all text-sm text-ink-muted">{link}</span>
                <Button variant="outline" disabled={!link} onClick={() => void copy()}>
                  {t('copy')}
                </Button>
                <Button asChild variant="outline">
                  <a href={link || '/khach/'} target="_blank" rel="noopener">
                    {t('open')}
                  </a>
                </Button>
              </div>
              {error ? (
                <Notice tone="danger" live>
                  {t(`errors.${portalErrorKey(error)}`)}
                </Notice>
              ) : null}
            </CardHeader>
          </Card>
          <BrandForm key={formReset} settings={settings} me={me} onError={handleError} />
        </>
      ) : null}
    </div>
  );
}
