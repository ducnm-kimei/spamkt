'use client';
// The QR step of connecting / rescanning a branch's Zalo (US-CH-01, US-CH-04; wireframe notes
// 7–10, 12; brainstorm D7). Polls GET /channel-accounts/{id}/qr while open. A code past its
// `expiresAt` (server clock) is never drawn; without a newer one within 10 s the panel offers a new
// code. The image goes only from the query to the <img>: never into state, a ref, a toast or a log.
//
// An attempt (the dialog's POST, or [Tạo mã mới] / [Quét lại] here) only queues a command for the
// gateway: until it acts, /qr still answers the state the account had when the attempt started
// (`connected`, `qr_expired`, …). So for 20 s an answer without a fresh code that still shows that
// starting state is ignored (polling goes on, "Đang tạo mã QR…"). The attempt settles on a fresh
// unexpired code or on any other state (a `connected` counts only if the start was not connected);
// still nothing after 20 s: "Chưa nhận được mã mới" and [Thử lại], never a false "Đã kết nối".
import { CHANNEL_ACCOUNT_ERROR_CODES, type SessionState } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useReducer, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api/client';
import { channelErrorKey } from '@/lib/channel/errors';
import { CHANNEL_KEYS, useChannelAccounts, useChannelQr, useRescan } from '@/lib/channel/queries';

/** How long a dead code may wait for its replacement before the panel says it expired. */
const RENEWAL_GRACE_MS = 10_000;
/** How long the old state of the account is taken as "the gateway has not acted yet". */
export const ATTEMPT_GRACE_MS = 20_000;
const QR_SIZE_PX = 256;

/** Where an attempt started: device time, and the account as the POST answered it. */
export interface QrAttempt {
  at: number;
  sessionState: SessionState;
  statusReason: string | null;
}
export const attemptFrom = (account: {
  sessionState: SessionState;
  statusReason: string | null;
}): QrAttempt => ({
  at: Date.now(),
  sessionState: account.sessionState,
  statusReason: account.statusReason,
});

export function QrPanel({
  accountId,
  start,
  onDone,
  onConfirmRequired,
  renderMismatchActions,
}: Readonly<{
  accountId: string;
  /** The attempt the dialog started (read once, on mount). */
  start: QrAttempt;
  onDone: () => void;
  /** A rescan here answered 409 CHANNEL_RESCAN_CONFIRM_REQUIRED (the account is live). */
  onConfirmRequired?: () => void;
  renderMismatchActions?: () => ReactNode;
}>) {
  const t = useTranslations('channel');
  const client = useQueryClient();
  const [attempt, setAttempt] = useState(() => ({ ...start, settled: false }));
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const now = Date.now();
  const waiting = !attempt.settled && now < attempt.at + ATTEMPT_GRACE_MS;
  const qr = useChannelQr(accountId, true, waiting);
  const accounts = useChannelAccounts(true);
  const rescan = useRescan(accountId);
  const data = qr.data;

  // Device-clock deadline of the image on screen, and of the last image seen (a number, not the
  // image), so "expired" can be told after the API stops returning one.
  const current = data?.qr ? Date.parse(data.qr.expiresAt) - data.offsetMs : null;
  const [lastDeadline, setLastDeadline] = useState<number | null>(null);
  if (current !== null && current !== lastDeadline) setLastDeadline(current);
  const deadline = current ?? lastDeadline;
  const live = current !== null && now < current ? data?.qr : undefined;

  // An answer fetched after the attempt started that is not the starting state settles it.
  const fresh =
    data !== undefined &&
    qr.dataUpdatedAt >= attempt.at &&
    (live !== undefined ||
      (!(data.sessionState === 'connected' && attempt.sessionState === 'connected') &&
        (data.sessionState !== attempt.sessionState ||
          data.statusReason !== attempt.statusReason)));
  if (!attempt.settled && fresh) setAttempt({ ...attempt, settled: true });

  useEffect(() => {
    const at = [
      ...(deadline === null ? [] : [deadline, deadline + RENEWAL_GRACE_MS]),
      ...(attempt.settled ? [] : [attempt.at + ATTEMPT_GRACE_MS]),
    ];
    const timers = at.map((when) => setTimeout(rerender, Math.max(0, when - Date.now()) + 1));
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, [deadline, attempt]);

  const connected = attempt.settled && data?.sessionState === 'connected';
  useEffect(() => {
    if (connected) void client.invalidateQueries({ queryKey: CHANNEL_KEYS.accounts });
  }, [connected, client]);

  const startAgain = () => {
    // One command at a time: none while one is sent or still within its grace.
    if (rescan.isPending || (!attempt.settled && Date.now() < attempt.at + ATTEMPT_GRACE_MS))
      return;
    rescan.mutate(false, {
      onSuccess: (account) => {
        setLastDeadline(null);
        setAttempt({ ...attemptFrom(account), settled: false });
      },
      onError: (error) => {
        if (
          error instanceof ApiError &&
          error.code === CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_RESCAN_CONFIRM_REQUIRED
        )
          onConfirmRequired?.();
      },
    });
  };
  const reason = data?.statusReason ?? null;
  const expired =
    reason === 'qr_expired' || (deadline !== null && now >= deadline + RENEWAL_GRACE_MS);
  const loadError =
    qr.error instanceof ApiError && qr.error.status === 503
      ? t('qr.retrying')
      : t(`errors.${channelErrorKey(qr.error)}` as const);

  // One live region for the status line, so each change of state is announced.
  let status: { glyph?: string; text: string };
  let before: ReactNode = null;
  let after: ReactNode = null;
  const newCode = (label: string) => (
    <div>
      <Button onClick={startAgain}>{label}</Button>
    </div>
  );
  if (!attempt.settled) {
    if (waiting) status = { text: qr.isError ? loadError : t('qr.preparing') };
    else {
      status = { text: t('qr.noNewCode') };
      after = newCode(t('retry'));
    }
  } else if (connected) {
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
        <Button variant="outline" onClick={startAgain}>
          {t('qr.rescan')}
        </Button>
        {renderMismatchActions?.()}
      </div>
    );
  } else if (reason === 'qr_declined') {
    status = { glyph: '⚠', text: t('qr.declined') };
    after = newCode(t('qr.newCode'));
  } else if (expired) {
    status = { text: t('qr.expired') };
    after = newCode(t('qr.newCode'));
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
    status = { text: loadError };
  } else {
    status = { text: t('qr.preparing') };
  }

  const rescanFailed =
    rescan.isError &&
    !(
      rescan.error instanceof ApiError &&
      rescan.error.code === CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_RESCAN_CONFIRM_REQUIRED &&
      onConfirmRequired
    );
  return (
    <div className="flex flex-col gap-3">
      {before}
      <p aria-live="polite" className="text-sm font-medium">
        {status.glyph ? <span aria-hidden="true">{status.glyph} </span> : null}
        {status.text}
      </p>
      {after}
      {rescanFailed ? (
        <FormError id="channel-rescan-error">
          {t(`errors.${channelErrorKey(rescan.error)}` as const)}
        </FormError>
      ) : null}
      {connected ? null : <p className="text-sm text-ink-muted sm:hidden">{t('qr.otherDevice')}</p>}
    </div>
  );
}
