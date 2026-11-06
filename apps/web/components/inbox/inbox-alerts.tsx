'use client';
// Above the inbox columns (S2-17e; US-INB-07, US-CH-07; wireframe inbox.md note 2 and
// "Mất kết nối realtime"): "Đang kết nối lại…" once the socket has been down for 2 s, and one
// short sentence for the degraded Zalo accounts in the caller's chat scope. It names the branch
// only: no status reason, no account id. The list reloads on `channel.status_changed`, on every
// connect and every 5 minutes (useChannelStatus; a "down for 5 minutes" crossing has no event,
// OWNER-REPORT S2-15c). The owner also gets the way to Kênh Zalo.
import { REALTIME_EVENTS } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { buttonVariants } from '@/components/ui/button';
import { can, type Me } from '@/lib/auth/use-me';
import { INBOX_KEYS, useChannelStatus } from '@/lib/inbox/queries';
import { useRealtimeConnected, useRealtimeSync } from '@/lib/realtime/realtime-provider';

const STRIP_AFTER_MS = 2_000;

export function InboxAlerts({ me }: Readonly<{ me: Pick<Me, 'permissions'> }>) {
  return (
    <>
      <ReconnectStrip />
      <ChannelBanner me={me} />
    </>
  );
}

function ReconnectStrip() {
  const t = useTranslations('inbox.alerts');
  const connected = useRealtimeConnected();
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (connected) return undefined;
    const timer = setTimeout(() => setLate(true), STRIP_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [connected]);
  // The live region stays mounted so that its text is announced when it appears.
  return (
    <div role="status" aria-live="polite">
      {late && !connected ? (
        <p className="border-b border-line bg-surface-raised px-4 py-1 text-sm text-ink-muted">
          {t('reconnecting')}
        </p>
      ) : null}
    </div>
  );
}

function ChannelBanner({ me }: Readonly<{ me: Pick<Me, 'permissions'> }>) {
  const t = useTranslations('inbox.alerts');
  const format = useFormatter();
  const client = useQueryClient();
  const status = useChannelStatus();
  useRealtimeSync([REALTIME_EVENTS.channelStatusChanged], () => {
    void client.invalidateQueries({ queryKey: INBOX_KEYS.channelStatus });
  });
  if (status.isError || !status.data) return null;
  const degraded = status.data.filter((item) => item.status === 'degraded');
  const first = degraded[0];
  if (first === undefined) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line bg-surface-raised px-4 py-2 text-sm">
      <p role="status" className="min-w-0 flex-1 font-medium">
        <span aria-hidden="true">⚠ </span>
        {t('channelDown', { branch: first.branchName })}
        {degraded.length > 1
          ? ` ${t('channelMore', { count: format.number(degraded.length - 1) })}`
          : null}
      </p>
      {can(me, 'channel.connect') ? (
        <Link
          href="/cai-dat/kenh-zalo"
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          {t('openChannel')}
        </Link>
      ) : null}
    </div>
  );
}
