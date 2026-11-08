'use client';
// The owner's app-wide Zalo alert (US-CH-07; wireframe note 14; brainstorm D10). Same health query
// and realtime reload as the Kênh Zalo page (one cache); re-evaluated every 30 s so a "disconnected
// for more than 5 minutes" crossing shows without an event. [✕] hides the alerts on screen until
// their state changes (in memory only). Nothing for anyone without channel.connect: no request.
import { X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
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

  // Nothing loaded yet (or the first load failed): nothing to say. A failed background reload
  // keeps the last answer, so a live alert does not vanish with the network.
  if (!health.data) return null;
  // The 5-minute threshold on the server's clock: `asOf` against when the answer arrived. The tick
  // may lag the answer by up to 30 s: never measure from before it.
  const skew = Date.parse(health.data.asOf) - health.dataUpdatedAt;
  const reference = Math.max(now.getTime(), health.dataUpdatedAt);
  const serverNow = new Date(reference + (Number.isFinite(skew) ? skew : 0));
  const shown = ownerAlertsOf(health.data.items, serverNow).filter(
    (item) => !dismissed.has(alertKey(item)),
  );
  const first = shown[0];
  if (first === undefined) return null;

  const values = { branch: first.branchName, state: t(sessionStateKey(first.sessionState)) };
  // A known reason is added unless it is the state itself (taken_over: the label already says it).
  const message =
    isKnownReason(first.statusReason) && first.statusReason !== first.sessionState
      ? t('alert.withReason', { ...values, reason: t(statusReasonKey(first.statusReason)) })
      : t('alert.message', values);

  return (
    <div className="mx-auto w-full max-w-[1720px] px-[34px] pt-8 min-[761px]:max-[1350px]:px-[25px] min-[761px]:max-[1350px]:pt-[27px]">
      <Notice tone="warning" live>
        <div className="flex flex-wrap items-center gap-3">
          <p className="flex-1 font-medium">
            {message}
            {shown.length > 1 ? ` ${t('alert.more', { count: shown.length - 1 })}` : null}
          </p>
          <Link
            href="/cai-dat/kenh-zalo"
            className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11' })}
          >
            {t('alert.open')}
          </Link>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('alert.dismiss')}
            onClick={() => setDismissed(new Set([...dismissed, ...shown.map(alertKey)]))}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      </Notice>
    </div>
  );
}
