'use client';
// S3-18m; US-CUS-06; brainstorm §3.16; invariants 2, 3, 7: the label of the consent text the spa
// uses (not the text itself). Display only: the API checks tenant.settings; the version can be
// changed, never cleared.
import { CONSENT_TEXT_VERSION_PATTERN } from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { TENANT_KEY, useTenantProfile } from '@/lib/tenant/queries';

export function ConsentVersionCard() {
  const t = useTranslations('settings.consentVersion');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const tenant = useTenantProfile();
  const ids = { input: useId(), hint: useId() };
  const [value, setValue] = useState('');
  const [bad, setBad] = useState(false);
  const current = tenant.data?.settings.consentTextVersion ?? null;
  const save = useMutation({
    mutationFn: (consentTextVersion: string) =>
      unwrap(session.api().PATCH('/tenant', { body: { consentTextVersion } })),
    onSuccess: async () => {
      setValue('');
      await client.invalidateQueries({ queryKey: TENANT_KEY });
      toast({ title: t('saved') });
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending || !tenant.data) return;
    const next = value.trim();
    if (!CONSENT_TEXT_VERSION_PATTERN.test(next)) return setBad(true);
    setBad(false);
    save.mutate(next);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent>
        <form aria-label={t('title')} onSubmit={submit} noValidate className="flex flex-col gap-3">
          {tenant.isPending ? (
            <div role="status" aria-label={t('loading')}>
              <Skeleton className="h-5 w-48" />
            </div>
          ) : null}
          {tenant.isError ? (
            <FormError id="consent-version-load-error">{t('loadError')}</FormError>
          ) : null}
          {tenant.data ? (
            <p className="text-sm">
              {t('current')}{' '}
              <span className="font-medium break-words">{current ?? t('unset')}</span>
            </p>
          ) : null}
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.input} className="text-sm font-medium">
              {t('field')}
            </label>
            <Input
              id={ids.input}
              value={value}
              maxLength={40}
              aria-describedby={ids.hint}
              onChange={(e) => setValue(e.target.value)}
            />
            <p id={ids.hint} className="text-sm text-ink-muted">
              {t('hint')}
            </p>
          </div>
          {bad ? <FormError id="consent-version-invalid">{t('invalid')}</FormError> : null}
          {save.isError ? <FormError id="consent-version-error">{t('error')}</FormError> : null}
          <div className="flex justify-end">
            <Button
              type="submit"
              aria-label={t('saveLabel')}
              aria-disabled={save.isPending || !tenant.data}
            >
              {save.isPending ? t('saving') : t('save')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
