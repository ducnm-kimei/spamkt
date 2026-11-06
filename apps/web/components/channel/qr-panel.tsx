'use client';
// The QR step of connecting / rescanning a branch's Zalo (US-CH-01, US-CH-04; wireframe notes 7–10,
// 12; brainstorm D7). Polls GET /channel-accounts/{id}/qr while open. A code past its `expiresAt`
// (server clock) is never drawn; without a newer one within 10 s the panel offers a new code. The
// image goes only from the query to the <img>: never into state, a ref, a toast or a log.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useReducer, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api/client';
import { channelErrorKey } from '@/lib/channel/errors';
import { CHANNEL_KEYS, useChannelAccounts, useChannelQr } from '@/lib/channel/queries';

/** How long a dead code may wait for its replacement before the panel says it expired. */
const RENEWAL_GRACE_MS = 10_000;
const QR_SIZE_PX = 256;

export function QrPanel({
  accountId,
  onDone,
  onRescan,
  renderMismatchActions,
}: Readonly<{
  accountId: string;
  onDone: () => void;
  onRescan: () => void;
  renderMismatchActions?: () => ReactNode;
}>) {
  const t = useTranslations('channel');
  const client = useQueryClient();
  const qr = useChannelQr(accountId, true);
  const accounts = useChannelAccounts(true);
  const data = qr.data;
  const connected = data?.sessionState === 'connected';

  // Device-clock deadline of the image on screen, and of the last image seen (a number, not the
  // image), so "expired" can be told after the API stops returning one.
  const current = data?.qr ? Date.parse(data.qr.expiresAt) - data.offsetMs : null;
  const [lastDeadline, setLastDeadline] = useState<number | null>(null);
  if (current !== null && current !== lastDeadline) setLastDeadline(current);
  const deadline = current ?? lastDeadline;
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (deadline === null) return undefined;
    const timers = [deadline, deadline + RENEWAL_GRACE_MS].map((at) =>
      setTimeout(rerender, Math.max(0, at - Date.now()) + 1),
    );
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, [deadline]);

  useEffect(() => {
    if (connected) void client.invalidateQueries({ queryKey: CHANNEL_KEYS.accounts });
  }, [connected, client]);

  const rescan = () => {
    setLastDeadline(null);
    onRescan();
  };
  const now = Date.now();
  const reason = data?.statusReason ?? null;
  const expired =
    reason === 'qr_expired' ||
    reason === 'qr_declined' ||
    (deadline !== null && now >= deadline + RENEWAL_GRACE_MS);
  const live = current !== null && now < current ? data?.qr : undefined;

  // One live region for the status line, so each change of state is announced.
  let status: { glyph?: string; text: string };
  let before: ReactNode = null;
  let after: ReactNode = null;
  if (connected) {
    const name = accounts.data?.find((account) => account.id === accountId)?.displayName;
    status = { glyph: '●', text: t('qr.connected') };
    after = (
      <>
        <p className="text-sm">{t('qr.account', { name: name ?? t('none') })}</p>
        <p className="text-sm text-ink-muted">{t('qr.connectedBody')}</p>
        <div className="flex justify-end">
          <Button onClick={onDone}>{t('qr.done')}</Button>
        </div>
      </>
    );
  } else if (reason === 'account_mismatch') {
    status = { glyph: '⚠', text: t('qr.mismatch') };
    after = (
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={rescan}>
          {t('qr.rescan')}
        </Button>
        {renderMismatchActions?.()}
      </div>
    );
  } else if (expired) {
    status = { text: t('qr.expired') };
    after = (
      <div>
        <Button onClick={rescan}>{t('qr.newCode')}</Button>
      </div>
    );
  } else if (data?.sessionState === 'connecting') {
    status = { glyph: '◐', text: t('qr.connecting') };
  } else if (live) {
    status = { glyph: '◐', text: t('qr.waiting') };
    before = (
      <>
        <img
          alt={t('qr.alt')}
          src={`data:image/png;base64,${live.image}`}
          width={QR_SIZE_PX}
          height={QR_SIZE_PX}
          className="mx-auto size-64 max-w-full rounded-md border border-line bg-surface"
        />
        <p className="text-sm">{t('qr.instructions')}</p>
      </>
    );
  } else if (qr.isError) {
    const unavailable = qr.error instanceof ApiError && qr.error.status === 503;
    status = {
      text: unavailable ? t('qr.retrying') : t(`errors.${channelErrorKey(qr.error)}` as const),
    };
  } else {
    status = { text: t('qr.preparing') };
  }

  return (
    <div className="flex flex-col gap-3">
      {before}
      <p aria-live="polite" className="text-sm font-medium">
        {status.glyph ? <span aria-hidden="true">{status.glyph} </span> : null}
        {status.text}
      </p>
      {after}
      {connected ? null : <p className="text-sm text-ink-muted sm:hidden">{t('qr.otherDevice')}</p>}
    </div>
  );
}
