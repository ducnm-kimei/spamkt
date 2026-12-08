'use client';

import type { PortalSettings } from '@spamkt/shared';
import { useId, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { can, type Me } from '@/lib/auth/use-me';
import { useChannelAccounts } from '@/lib/channel/queries';
import { hasChanges, usePortalSettingsQuery, useUpdatePortalSettings } from '@/lib/portal/settings';

const draftOf = (settings: PortalSettings) => ({
  displayName: settings.displayName,
  intro: settings.intro ?? '',
  primaryColor: settings.primaryColor,
  showPrices: settings.showPrices,
  visitReminderText: settings.visitReminderText ?? '',
  senderChannelAccountId: settings.senderChannelAccountId,
});
type TextKey = 'displayName' | 'intro' | 'visitReminderText';

export function BrandForm({
  settings,
  me,
  onError,
}: Readonly<{
  settings: PortalSettings;
  me: Me;
  onError: (error: unknown) => void;
}>) {
  const t = useTranslations('settings.portal');
  const id = useId();
  const { toast } = useToast();
  const save = useUpdatePortalSettings();
  const view = usePortalSettingsQuery(false);
  const accounts = useChannelAccounts(me.isOwner && can(me, 'channel.view'));
  const eligible = (accounts.data ?? []).filter(
    (account) => account.kind === 'zalo_personal' && account.sessionState === 'connected',
  );
  const [draft, setDraft] = useState(() => draftOf(settings));
  const isAll = me.permissions['portal.settings']?.all === true;
  const locked = !isAll || save.isPending;
  const patch = {
    ...draft,
    senderChannelAccountId: me.isOwner
      ? draft.senderChannelAccountId
      : settings.senderChannelAccountId,
  };
  const nameValid = draft.displayName.trim().length > 0 && draft.displayName.trim().length <= 80;
  const colorValid = /^#[0-9a-f]{6}$/i.test(draft.primaryColor);
  const valid =
    nameValid && colorValid && draft.intro.length <= 1000 && draft.visitReminderText.length <= 300;
  const changed = hasChanges(settings, patch);
  const controls =
    'min-h-11 w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50';
  const textField = (key: TextKey, label: string, maxLength: number) => {
    const invalid = key === 'displayName' && !nameValid;
    const hint = invalid
      ? t('brand.nameInvalid')
      : key === 'intro'
        ? t('brand.count', { count: draft.intro.length })
        : null;
    const props = {
      id: `${id}-${key}`,
      value: draft[key],
      disabled: locked,
      maxLength,
      'aria-invalid': invalid,
      'aria-describedby': hint ? `${id}-${key}-hint` : undefined,
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        setDraft({ ...draft, [key]: event.target.value }),
    };
    return (
      <div className="flex flex-col gap-1.5">
        <label htmlFor={props.id}>{label}</label>
        {key === 'displayName' ? (
          <Input {...props} required />
        ) : (
          <textarea {...props} className={controls} rows={4} />
        )}
        {hint ? (
          <span
            id={`${id}-${key}-hint`}
            className={invalid ? 'text-sm text-danger' : 'text-xs text-ink-muted'}
          >
            {hint}
          </span>
        ) : null}
      </div>
    );
  };
  return (
    <form
      noValidate
      className="flex flex-col gap-4 rounded-card border border-line bg-surface-raised p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (locked || !valid || !changed) return;
        onError(null);
        save.mutate(
          { settings, patch },
          {
            onSuccess: () => {
              onError(null);
              toast({ title: t('saved') });
            },
            onError,
          },
        );
      }}
    >
      <h3 className="text-lg font-semibold">{t('brand.title')}</h3>
      {!isAll ? <p className="text-sm text-ink-muted">{t('brand.readOnly')}</p> : null}
      {view.data?.warnings.includes('PRIMARY_COLOR_DARKENED') ? (
        <Notice live>{t('brand.darkened', { color: view.data.settings.primaryColor })}</Notice>
      ) : null}
      {textField('displayName', t('brand.name'), 80)}
      {textField('intro', t('brand.intro'), 1000)}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-color`}>{t('brand.color')}</label>
        <div className="flex items-center gap-3">
          <input
            id={`${id}-color`}
            type="color"
            className="h-11 w-14 rounded-control border border-line focus-visible:outline-2 focus-visible:outline-brand"
            value={colorValid ? draft.primaryColor : settings.primaryColor}
            disabled={locked}
            onChange={(e) => setDraft({ ...draft, primaryColor: e.target.value })}
          />
          <Input
            aria-label={t('brand.colorCode')}
            value={draft.primaryColor}
            disabled={locked}
            aria-invalid={!colorValid}
            aria-describedby={!colorValid ? `${id}-color-error` : undefined}
            onChange={(e) => setDraft({ ...draft, primaryColor: e.target.value })}
          />
        </div>
        {!colorValid ? (
          <p id={`${id}-color-error`} className="text-sm text-danger">
            {t('brand.colorInvalid')}
          </p>
        ) : null}
      </div>
      <label className="flex min-h-11 items-center gap-3">
        <input
          type="checkbox"
          className="size-5 accent-brand focus-visible:outline-2 focus-visible:outline-brand"
          checked={draft.showPrices}
          disabled={locked}
          onChange={(e) => setDraft({ ...draft, showPrices: e.target.checked })}
        />
        {t('brand.showPrices')}
      </label>
      {textField('visitReminderText', t('brand.reminder'), 300)}
      {me.isOwner ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-sender`}>{t('sender.label')}</label>
          <select
            id={`${id}-sender`}
            className={controls}
            value={draft.senderChannelAccountId ?? ''}
            disabled={locked || !can(me, 'channel.view') || accounts.isPending || accounts.isError}
            onChange={(e) => setDraft({ ...draft, senderChannelAccountId: e.target.value || null })}
          >
            <option value="">{t('sender.unselected')}</option>
            {draft.senderChannelAccountId &&
            !eligible.some((a) => a.id === draft.senderChannelAccountId) ? (
              <option value={draft.senderChannelAccountId}>{t('sender.disconnected')}</option>
            ) : null}
            {eligible.map((account) => (
              <option key={account.id} value={account.id}>
                {account.displayName ?? account.id}
              </option>
            ))}
          </select>
          {eligible.length === 0 && !accounts.isFetching ? (
            <p className="text-sm text-ink-muted">
              {t('sender.none')}{' '}
              <a
                className="text-brand underline focus-visible:outline-2 focus-visible:outline-brand"
                href="/cai-dat/kenh-zalo"
              >
                {t('sender.connect')}
              </a>
            </p>
          ) : null}
          {accounts.isError ? (
            <Notice tone="danger" live>
              {t('errors.generic')}{' '}
              <Button variant="outline" onClick={() => void accounts.refetch()}>
                {t('retry')}
              </Button>
            </Notice>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-ink-muted">{t('sender.ownerOnly')}</p>
      )}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={locked || !changed || !valid}>
          {t('save')}
        </Button>
        <Button
          variant="outline"
          disabled={locked || !changed}
          onClick={() => {
            setDraft(draftOf(settings));
            onError(null);
          }}
        >
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}
