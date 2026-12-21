'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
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
import { BranchesPanel } from './branches-panel';
import { PackagesPanel } from './packages-panel';
import { ProductsPanel } from './products-panel';
import { ServicesPanel } from './services-panel';
import { TermsPanel } from './terms-panel';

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
  const [confirmEnable, setConfirmEnable] = useState(false);
  useEffect(() => {
    setLink(`${window.location.origin}/khach/`);
  }, []);
  const view = query.data;
  const settings = view?.settings;
  const key = query.isError ? portalErrorKey(query.error) : null;
  const isAll = me.permissions['portal.settings']?.all === true;
  const empty = ![
    ...(view?.branches ?? []),
    ...(view?.services ?? []),
    ...(view?.packages ?? []),
  ].some((r) => r.published);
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
  const toggle = (enabled: boolean) => {
    if (!settings || !isAll || save.isPending) return;
    setError(null);
    save.mutate(
      { settings, patch: { enabled } },
      {
        onSuccess: () => {
          setConfirmEnable(false);
          toast({ title: t('saved') });
        },
        onError: handleError,
      },
    );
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
      {settings && view && !query.isError ? (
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
                    if (settings.enabled || !empty) toggle(!settings.enabled);
                    else if (isAll && !save.isPending) {
                      setError(null);
                      setConfirmEnable(true);
                    }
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
              {error && !confirmEnable ? (
                <Notice tone="danger" live>
                  {t(`errors.${portalErrorKey(error)}`)}
                </Notice>
              ) : null}
            </CardHeader>
          </Card>
          <BrandForm key={formReset} settings={settings} me={me} onError={handleError} />
          <TermsPanel settings={settings} me={me} onError={handleError} />
          <BranchesPanel rows={view.branches} />
          <ServicesPanel rows={view.services} editable={isAll} />
          <PackagesPanel rows={view.packages} editable={isAll} />
          <ProductsPanel rows={view.products} editable={isAll} />
          <ConfirmDialog
            open={confirmEnable}
            title={t('publication.emptyTitle')}
            body={t('publication.emptyBody')}
            confirmLabel={t('publication.enableAnyway')}
            pending={save.isPending}
            error={confirmEnable && error ? t(`errors.${portalErrorKey(error)}`) : null}
            onConfirm={() => toggle(true)}
            onClose={() => setConfirmEnable(false)}
          />
        </>
      ) : null}
    </div>
  );
}
