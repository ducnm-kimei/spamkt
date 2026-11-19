'use client';

import { CONSENT_TEXT_VERSION_PATTERN } from '@spamkt/shared';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { usePatchTenantBooking, useTenantBooking } from '@/lib/booking/tenant-booking';

export function PublicToggleCard() {
  const t = useTranslations('settings.booking.public');
  const booking = useTranslations('settings.booking');
  const query = useTenantBooking(true);
  const update = usePatchTenantBooking();
  const { toast } = useToast();
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState<'versionInvalid' | 'consentRequired' | null>(null);
  const [asking, setAsking] = useState(false);
  const ids = { input: useId(), hint: useId(), error: useId(), switch: useId() };
  const data = query.data;
  const value = draft ?? data?.consentTextVersion ?? '';
  const errorKey = update.isError ? bookingErrorKey(update.error) : null;
  const fieldError =
    invalid === 'versionInvalid'
      ? t('versionInvalid')
      : invalid === 'consentRequired' || errorKey === 'consentRequired'
        ? booking('errors.consentRequired')
        : null;
  const error = fieldError ?? (errorKey ? booking(`errors.${errorKey}`) : null);
  const validate = (enabling: boolean) => {
    update.reset();
    setInvalid(null);
    if (enabling && !value && data?.consentTextVersion) return true;
    if (enabling && !value) {
      setInvalid('consentRequired');
      return false;
    }
    if (!CONSENT_TEXT_VERSION_PATTERN.test(value)) {
      setInvalid('versionInvalid');
      return false;
    }
    return true;
  };
  const patch = async (body: components['schemas']['BookingPatchDto']) => {
    if (update.isPending) return;
    setInvalid(null);
    try {
      await update.mutateAsync(body);
      if (body.consentTextVersion !== undefined) setDraft(undefined);
      toast({ title: booking('saved') });
    } catch {
      // The mutation error is rendered below the field; keep the server's toggle state.
    } finally {
      setAsking(false);
    }
  };
  const toggle = () => {
    if (!data || update.isPending) return;
    if (data.publicEnabled) void patch({ publicEnabled: false });
    else if (validate(true)) setAsking(true);
  };
  const enable = () => {
    if (!data || update.isPending || !validate(true)) return;
    void patch({
      publicEnabled: true,
      ...(value && value !== data.consentTextVersion ? { consentTextVersion: value } : {}),
    });
  };
  const saveVersion = (event: FormEvent) => {
    event.preventDefault();
    if (!data || update.isPending || !validate(false)) return;
    void patch({ consentTextVersion: value });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        {query.isPending ? (
          <Skeleton role="status" aria-label={t('loading')} className="h-32" />
        ) : null}
        {query.isError ? (
          <Notice tone="danger" live>
            <p>{booking(`errors.${bookingErrorKey(query.error)}`)}</p>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              {booking('retry')}
            </Button>
          </Notice>
        ) : null}
        {data ? (
          <>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <label htmlFor={ids.switch} className="text-sm font-medium">
                {t('switch')}
              </label>
              <Button
                id={ids.switch}
                role="switch"
                aria-label={t('switch')}
                aria-checked={data.publicEnabled}
                variant={data.publicEnabled ? 'default' : 'outline'}
                disabled={update.isPending}
                onClick={toggle}
              >
                {t(data.publicEnabled ? 'on' : 'off')}
              </Button>
            </div>
            <Notice>{t('warning')}</Notice>
            <form onSubmit={saveVersion} noValidate className="flex min-w-0 flex-col gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor={ids.input} className="text-sm font-medium">
                  {t('consentLabel')}
                </label>
                <Input
                  id={ids.input}
                  value={value}
                  disabled={update.isPending}
                  aria-invalid={!!fieldError}
                  aria-describedby={[ids.hint, ...(error ? [ids.error] : [])].join(' ')}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setInvalid(null);
                    update.reset();
                  }}
                />
                <p id={ids.hint} className="text-sm text-ink-muted">
                  {t('consentHint')}
                </p>
                {error ? <FormError id={ids.error}>{error}</FormError> : null}
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="submit" disabled={update.isPending}>
                  {t('saveVersion')}
                </Button>
              </div>
            </form>
            <ConfirmDialog
              open={asking}
              title={t('confirmTitle')}
              body={t('confirmBody')}
              confirmLabel={t('confirm')}
              pending={update.isPending}
              onConfirm={enable}
              onClose={() => setAsking(false)}
            />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
