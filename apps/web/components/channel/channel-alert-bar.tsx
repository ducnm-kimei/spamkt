'use client';
// The owner's app-wide Zalo alert (US-CH-07; wireframe note 14; brainstorm D10). Same health query
// and realtime reload as the Kênh Zalo page (one cache); re-evaluated every 30 s so a "disconnected
// for more than 5 minutes" crossing shows without an event. [✕] hides the alerts on screen until
// their state changes (in memory only). Nothing for anyone without channel.connect: no request.
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@/components/ui/button';
import { can, type Me } from '@/lib/auth/use-me';
import { alertKey, ownerAlertsOf } from '@/lib/channel/alerts';
import { isKnownReason, sessionStateKey, statusReasonKey } from '@/lib/channel/labels';
import { useChannelHealth, useChannelRealtime } from '@/lib/channel/queries';

const TICK_MS = 30_000;

export function ChannelAlertBar({ me }: Readonly<{ me: Pick<Me, 'permissions'> }>) {
  return can(me, 'channel.connect') ? <OwnerAlertBar /> : null;
}

function OwnerAlertBar() {
  const t = useTranslations('channel');
  const health = useChannelHealth();
  useChannelRealtime();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());

  if (!health.data || health.isError) return null;
  const shown = ownerAlertsOf(health.data.items, now).filter(
    (item) => !dismissed.has(alertKey(item)),
  );
  const first = shown[0];
  if (first === undefined) return null;

  const values = { branch: first.branchName, state: t(sessionStateKey(first.sessionState)) };
  const reason = t(statusReasonKey(first.statusReason));
  // A known reason is added unless the state label already says it (taken_over).
  const message =
    isKnownReason(first.statusReason) && !values.state.includes(reason)
      ? t('alert.withReason', { ...values, reason })
      : t('alert.message', values);

  return (
    <div className="border-b border-line bg-surface-raised">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3 px-4 py-2 text-sm">
        <p role="status" aria-live="polite" className="flex-1 font-medium">
          <span aria-hidden="true">⚠ </span>
          {message}
          {shown.length > 1 ? ` ${t('alert.more', { count: shown.length - 1 })}` : null}
        </p>
        <Link
          href="/cai-dat/kenh-zalo"
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          {t('alert.open')}
        </Link>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('alert.dismiss')}
          onClick={() => setDismissed(new Set([...dismissed, ...shown.map(alertKey)]))}
        >
          <span aria-hidden="true">✕</span>
        </Button>
      </div>
    </div>
  );
}
