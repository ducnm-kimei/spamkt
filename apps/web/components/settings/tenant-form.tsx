'use client';
// Spa name, brand colour (picked from the named palette; the portal editor also takes free hex) and
// the login-code switch (PATCH /tenant). The colour is shared with the customer portal, so it is sent
// only when the user actually picked a different one: a stale form editing just the name must not
// overwrite a colour changed meanwhile from the portal. The API applies the whole request or nothing: if turning the code on fails
// (OTP_CHANNEL_UNAVAILABLE) the name and colour are not saved either, and the form keeps what was typed.
import { BRAND_COLORS, LEGACY_BRAND_COLOR_HEX } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { settingsErrorKey } from '@/lib/settings/errors';
import { TENANT_KEY } from '@/lib/tenant/queries';

export { TENANT_KEY } from '@/lib/tenant/queries';

export function TenantForm() {
  const t = useTranslations('settings');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const ids = { name: useId(), otp: useId(), otpHint: useId() };
  const tenant = useQuery({
    queryKey: TENANT_KEY,
    queryFn: () => unwrap(session.api().GET('/tenant')),
  });
  const [name, setName] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [otp, setOtp] = useState(false);

  const loaded = tenant.data;
  useEffect(() => {
    if (!loaded) return;
    setName(loaded.name);
    setColor(loaded.settings.brandColor);
    setOtp(loaded.settings.loginOtp === 'on');
  }, [loaded]);

  const colorChanged =
    color !== null && color.toLowerCase() !== (loaded?.settings.brandColor ?? '').toLowerCase();

  const save = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await session.api().PATCH('/tenant', {
        body: {
          name: name.trim(),
          ...(colorChanged ? { brandColor: color } : {}),
          loginOtp: otp ? 'on' : 'off',
        },
      });
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: (data) => {
      client.setQueryData(TENANT_KEY, data);
      toast({ title: t('tenant.saved') });
    },
  });

  if (tenant.isError) {
    return (
      <section aria-label={t('tenant.title')} className="flex flex-col items-start gap-2">
        <Notice tone="danger" live>
          <div className="flex flex-col items-start gap-2">
            <p>{t('tenant.loadError')}</p>
            <Button variant="outline" onClick={() => void tenant.refetch()}>
              {t('tenant.retry')}
            </Button>
          </div>
        </Notice>
      </section>
    );
  }
  if (!loaded) return null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!save.isPending && name.trim()) save.mutate();
  };

  return (
    <section aria-label={t('tenant.title')}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.name} className="text-sm font-medium">
            {t('tenant.name')}
          </label>
          <Input
            id={ids.name}
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-medium">{t('tenant.color')}</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {BRAND_COLORS.map((c) => (
              <label key={c} className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="brand-color"
                  value={LEGACY_BRAND_COLOR_HEX[c]}
                  checked={color === LEGACY_BRAND_COLOR_HEX[c]}
                  onChange={() => setColor(LEGACY_BRAND_COLOR_HEX[c])}
                  className="size-4 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                />
                {t(`tenant.colors.${c}`)}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex items-start gap-2">
          <input
            id={ids.otp}
            type="checkbox"
            checked={otp}
            onChange={(e) => setOtp(e.target.checked)}
            aria-describedby={ids.otpHint}
            className="mt-1 size-4 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          />
          <div className="flex flex-col">
            <label htmlFor={ids.otp} className="text-sm font-medium">
              {t('tenant.loginOtp')}
            </label>
            <p id={ids.otpHint} className="text-sm text-ink-muted">
              {t('tenant.loginOtpHint')}
            </p>
          </div>
        </div>
        {save.isError ? (
          <FormError id="tenant-error">{t(`errors.${settingsErrorKey(save.error)}`)}</FormError>
        ) : null}
        <Button type="submit" aria-disabled={save.isPending} className="self-start">
          {save.isPending ? t('tenant.saving') : t('tenant.save')}
        </Button>
      </form>
    </section>
  );
}
