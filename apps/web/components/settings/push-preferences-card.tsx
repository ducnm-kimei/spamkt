'use client';
// S3-19g (US-PUSH-01, -07; brainstorm §3.7; invariants 2, 7): Settings → Thông báo, receive on/off,
// per-kind switches and personal quiet hours (Asia/Ho_Chi_Minh, overnight allowed). Each switch
// saves the whole object at once; the box always shows the server's value, so a failed save simply
// leaves it as it was. Display rules only: the API checks and validates every call again.
import { NOTIFICATION_SETTINGS_DEFAULTS, type NotificationSettings } from '@spamkt/shared';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useMe } from '@/lib/auth/use-me';
import {
  quietDraftValid,
  toggleKind,
  visibleKinds,
  type PushSettingKind,
} from '@/lib/push/preferences';
import { usePushSettings, useSavePushSettings } from '@/lib/push/queries';

const ROW = 'flex min-h-11 items-center justify-between gap-4 py-2';
const BOX = 'size-[18px] shrink-0 accent-brand disabled:opacity-50';

interface Draft {
  quietEnabled?: boolean;
  quietStart?: string;
  quietEnd?: string;
}

export function PushPreferencesCard() {
  const t = useTranslations('settings.notifications');
  const me = useMe();
  const query = usePushSettings();
  const save = useSavePushSettings();
  const [failed, setFailed] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [draft, setDraft] = useState<Draft>({});

  const settings: NotificationSettings = query.data ?? NOTIFICATION_SETTINGS_DEFAULTS;
  const quietEnabled = draft.quietEnabled ?? settings.quietEnabled;
  const quietStart = draft.quietStart ?? settings.quietStart ?? '';
  const quietEnd = draft.quietEnd ?? settings.quietEnd ?? '';
  const overnight = quietStart !== '' && quietEnd !== '' && quietStart > quietEnd;

  // Only a quiet-hours save clears the draft; other switches must not wipe times being typed.
  const send = (next: NotificationSettings, clearDraft = false) => {
    setFailed(false);
    save.mutate(next, {
      onSuccess: () => {
        if (clearDraft) setDraft({});
      },
      onError: () => {
        if (clearDraft) setDraft({});
        setFailed(true);
      },
    });
  };

  const toggleQuiet = (on: boolean) => {
    setInvalid(false);
    if (on) {
      setDraft((d) => ({ ...d, quietEnabled: true }));
      return;
    }
    send({ ...settings, quietEnabled: false }, true);
  };

  const saveQuiet = () => {
    const next = {
      quietEnabled,
      quietStart: quietStart === '' ? null : quietStart,
      quietEnd: quietEnd === '' ? null : quietEnd,
    };
    if (!quietDraftValid(next)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    send({ ...settings, ...next }, true);
  };

  if (!query.data || !me.data) {
    return (
      <Card>
        <CardHeader>
          <CardTitle as="h2">{t('preferences')}</CardTitle>
        </CardHeader>
        <CardContent>
          {query.isError ? (
            <Notice tone="danger" live>
              {t('saveFailed')}
            </Notice>
          ) : (
            <Skeleton className="h-24" />
          )}
        </CardContent>
      </Card>
    );
  }

  const busy = save.isPending;
  const kindLabel = (kind: PushSettingKind) => t(`kinds.${kind}`);

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('preferences')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <label className={ROW}>
          <span>
            <b className="block font-semibold">{t('pushEnabled')}</b>
            <span className="text-sm text-ink-muted">{t('pushEnabledHint')}</span>
          </span>
          <input
            type="checkbox"
            className={BOX}
            checked={settings.pushEnabled}
            disabled={busy}
            onChange={(e) => send({ ...settings, pushEnabled: e.target.checked })}
          />
        </label>

        <fieldset className="flex flex-col divide-y divide-line" disabled={!settings.pushEnabled}>
          <legend className="pb-1 text-base font-semibold">{t('kindsTitle')}</legend>
          {visibleKinds(me.data).map((kind) => (
            <label key={kind} className={ROW}>
              <span>{kindLabel(kind)}</span>
              <input
                type="checkbox"
                className={BOX}
                aria-label={kindLabel(kind)}
                checked={!settings.kindsDisabled.includes(kind)}
                disabled={busy || !settings.pushEnabled}
                onChange={(e) => send(toggleKind(settings, kind, e.target.checked))}
              />
            </label>
          ))}
        </fieldset>

        <section className="flex flex-col gap-3">
          <label className={ROW}>
            <span className="font-semibold">{t('quiet')}</span>
            <input
              type="checkbox"
              className={BOX}
              checked={quietEnabled}
              disabled={busy}
              onChange={(e) => toggleQuiet(e.target.checked)}
            />
          </label>
          {quietEnabled ? (
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-sm">
                {t('quietFrom')}
                <Input
                  type="time"
                  className="w-auto"
                  value={quietStart}
                  aria-invalid={invalid || undefined}
                  onChange={(e) => setDraft((d) => ({ ...d, quietStart: e.target.value }))}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                {t('quietTo')}
                <Input
                  type="time"
                  className="w-auto"
                  value={quietEnd}
                  aria-invalid={invalid || undefined}
                  onChange={(e) => setDraft((d) => ({ ...d, quietEnd: e.target.value }))}
                />
              </label>
              {overnight ? (
                <span className="pb-3 text-sm text-ink-muted">{t('quietOvernight')}</span>
              ) : null}
              <Button onClick={saveQuiet} disabled={busy}>
                {t('quietSave')}
              </Button>
            </div>
          ) : null}
          {invalid ? (
            <p role="alert" className="text-sm text-danger">
              {t('quietInvalid')}
            </p>
          ) : null}
          <p className="text-sm text-ink-muted opacity-60">{t('quietShift')}</p>
        </section>

        {failed ? (
          <Notice tone="danger" live>
            {t('saveFailed')}
          </Notice>
        ) : null}
      </CardContent>
    </Card>
  );
}
