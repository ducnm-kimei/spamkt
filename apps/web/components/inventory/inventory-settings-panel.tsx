'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { ME_QUERY_KEY, type Me } from '@/lib/auth/use-me';
import { canManageAll } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { INVENTORY_AVAILABILITY_QUERY_KEY } from '@/lib/inventory/queries';
import {
  isAbort,
  useIdentityGeneration,
  useInventorySettings,
  useSaveInventorySettings,
  type InventorySettings,
} from '@/lib/inventory/settings';
import { buildInventorySettingsBody } from '@/lib/inventory/settings-form';

type Draft = {
  autoDeductEnabled: boolean;
  requireSecondApprover: boolean;
  expiryAlertDays: string;
  version: number;
};

const fromServer = (settings: InventorySettings): Draft => ({
  autoDeductEnabled: settings.autoDeductEnabled,
  requireSecondApprover: settings.requireSecondApprover,
  expiryAlertDays: String(settings.expiryAlertDays),
  version: settings.version,
});

export function InventorySettingsPanel({ me }: Readonly<{ me: Me }>) {
  const generation = useIdentityGeneration();
  // A new identity starts from a fresh editor: the old draft and errors never carry over.
  return <SettingsEditor key={generation} me={me} generation={generation} />;
}

function SettingsEditor({ me, generation }: Readonly<{ me: Me; generation: number }>) {
  const t = useTranslations('inventory.settings');
  const te = useTranslations('inventory.errors');
  const formatter = useFormatter();
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const client = useQueryClient();
  const id = useId();
  const settings = useInventorySettings(generation);
  const save = useSaveInventorySettings(generation);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [fieldError, setFieldError] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reloading, setReloading] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(true);
  const expiryRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (fieldError) expiryRef.current?.focus();
  }, [fieldError]);

  const editable = canManageAll(me);
  const pending = save.isPending || reloading;
  const conflict = error instanceof ApiError && error.status === 409;

  if (settings.isPending) {
    return (
      <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
        <h2 id={`${id}-title`} className="text-lg font-semibold">
          {t('title')}
        </h2>
        <div role="status" aria-label={t('loading')}>
          <Skeleton className="h-40" />
        </div>
      </section>
    );
  }
  if (settings.isError || !settings.data) {
    return (
      <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
        <h2 id={`${id}-title`} className="text-lg font-semibold">
          {t('title')}
        </h2>
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-card border border-danger bg-danger-soft p-4"
        >
          <div>
            <p>{t('loadError')}</p>
            <p className="text-sm">{errorText(settings.error)}</p>
          </div>
          <Button variant="outline" onClick={() => void settings.refetch()}>
            {t('retry')}
          </Button>
        </div>
      </section>
    );
  }

  const server = settings.data;
  const form = draft ?? fromServer(server);
  const locked = !editable || pending;
  const update = (patch: Partial<Draft>) => {
    if (locked) return;
    setDraft({ ...form, ...patch });
  };

  const submit = () => {
    if (sending.current || pending || !editable) return;
    // The open form may be stale: authorize against the current cached identity at submit time.
    const latest = client.getQueryData<Me>(ME_QUERY_KEY);
    if (
      !latest ||
      latest.user.id.toLowerCase() !== me.user.id.toLowerCase() ||
      !canManageAll(latest)
    )
      return;
    const built = buildInventorySettingsBody({
      autoDeductEnabled: form.autoDeductEnabled,
      requireSecondApprover: form.requireSecondApprover,
      expiryAlertDays: form.expiryAlertDays,
      expectedVersion: form.version,
    });
    if (!built.ok) {
      setFieldError(Boolean(built.errors.expiryAlertDays));
      return;
    }
    setFieldError(false);
    setError(null);
    sending.current = true;
    save.mutate(built.body, {
      onSuccess: () => {
        if (!mounted.current) return;
        setDraft(null);
        toast({ title: t('saved') });
      },
      onError: (failure) => {
        if (isAbort(failure) || !mounted.current) return;
        setError(failure);
        if (failure instanceof ApiError && failure.status === 403) {
          void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
          void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
        }
      },
      onSettled: () => {
        sending.current = false;
      },
    });
  };

  const reload = async () => {
    if (pending) return;
    setReloading(true);
    try {
      const result = await settings.refetch();
      if (!mounted.current) return;
      if (result.isSuccess) {
        setDraft(null);
        setError(null);
        setFieldError(false);
      }
    } finally {
      if (mounted.current) setReloading(false);
    }
  };

  const cutoff =
    server.autoDeductEnabled && server.autoDeductEnabledAt
      ? formatter.dateTime(new Date(server.autoDeductEnabledAt), {
          timeZone: 'Asia/Ho_Chi_Minh',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
        })
      : null;
  const errorId = `${id}-expiry-error`;
  const hintId = `${id}-expiry-hint`;
  const checkbox =
    'size-5 shrink-0 accent-brand focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-4 rounded-card border border-line bg-surface-raised p-4"
    >
      <div>
        <h2 id={`${id}-title`} className="text-lg font-semibold">
          {t('title')}
        </h2>
        <p className="text-sm text-ink-muted">{t(editable ? 'description' : 'readOnly')}</p>
      </div>
      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
        >
          <p>{errorText(error)}</p>
          {conflict ? (
            <Button variant="outline" aria-disabled={pending} onClick={() => void reload()}>
              {t('reload')}
            </Button>
          ) : null}
        </div>
      ) : null}
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="flex flex-col gap-2">
          <label className="flex min-h-11 items-center gap-3" htmlFor={`${id}-auto`}>
            <input
              id={`${id}-auto`}
              type="checkbox"
              className={checkbox}
              checked={form.autoDeductEnabled}
              disabled={locked}
              onChange={(event) => update({ autoDeductEnabled: event.target.checked })}
            />
            <span>{t('autoDeduct')}</span>
          </label>
          {cutoff ? (
            <div className="ml-8 text-sm text-ink-muted">
              <p>
                {t('cutoffLabel')} <time dateTime={server.autoDeductEnabledAt ?? ''}>{cutoff}</time>
              </p>
              <p>{t('cutoffNote')}</p>
            </div>
          ) : null}
        </div>
        <label className="flex min-h-11 items-center gap-3" htmlFor={`${id}-second`}>
          <input
            id={`${id}-second`}
            type="checkbox"
            className={checkbox}
            checked={form.requireSecondApprover}
            disabled={locked}
            onChange={(event) => update({ requireSecondApprover: event.target.checked })}
          />
          <span>{t('secondApprover')}</span>
        </label>
        <div className="flex max-w-xs flex-col gap-1.5">
          <label htmlFor={`${id}-expiry`} className="text-sm font-medium">
            {t('expiryDays')}
          </label>
          <Input
            ref={expiryRef}
            id={`${id}-expiry`}
            type="text"
            inputMode="numeric"
            value={form.expiryAlertDays}
            disabled={locked}
            aria-invalid={fieldError || undefined}
            aria-describedby={fieldError ? `${errorId} ${hintId}` : hintId}
            onChange={(event) => {
              setFieldError(false);
              update({ expiryAlertDays: event.target.value });
            }}
          />
          {fieldError ? (
            <p id={errorId} role="alert" className="text-sm text-danger">
              {te('expiryDaysInvalid')}
            </p>
          ) : null}
          <p id={hintId} className="text-xs text-ink-muted">
            {t('expiryHint')}
          </p>
        </div>
        {editable ? (
          <div>
            <Button type="submit" aria-disabled={pending} aria-busy={pending || undefined}>
              {t('save')}
            </Button>
          </div>
        ) : null}
      </form>
    </section>
  );
}
