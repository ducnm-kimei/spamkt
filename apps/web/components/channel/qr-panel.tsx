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
// A code is new when its `expiresAt` differs from the one on screen when the attempt started (the
// DTO has no id): a new live code is drawn at once, whatever reason the account still carries.
// `connecting` wins over "expired" ([Tạo mã mới] would cut the login under way). `disconnected` is
// passed through by every rescan: it is polled and shown as a status line, with no button. Stuck in
// `connecting` / `disconnected` for 2 minutes with no `connected` (one device clock across flips
// between the two, reset on entering them, on a new live code or a new command): "Kết nối đang lâu
// bất thường" and [Tạo mã mới]. A blocked account is not rescanned by the gateway: no button, a pointer to support.
// Polling stops on a state no code fixes (`taken_over` offers [Tải lại]), and after 3 failures in a
// row (404/503): a [Tải lại] instead of asking forever.
// Settled in `qr_required` with no code and no reason (S2-21b), two waits, each bounded: no code
// drawn yet in this attempt → "Đang tạo mã QR…" for PREPARING_TIMEOUT_MS, then "Chưa nhận được mã"
// and [Tạo mã mới]; a drawn code gone before its expiry (the gateway clears it once scanned, before
// `connected` lands) → "Đang xác nhận kết nối…" for CONNECTING_TIMEOUT_MS, then [Tạo mã mới]. A code
// gone that way is never called expired: only `qr_expired`, or a code that outlived its expiry.
import { CHANNEL_ACCOUNT_ERROR_CODES, type SessionState } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useReducer, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api/client';
import { channelErrorKey } from '@/lib/channel/errors';
import { sessionStateKey } from '@/lib/channel/labels';
import { CHANNEL_KEYS, useChannelAccounts, useChannelQr, useRescan } from '@/lib/channel/queries';
import { QrCountdown } from './qr-countdown';

/** How long a dead code may wait for its replacement before the panel says it expired. */
const RENEWAL_GRACE_MS = 10_000;
/** How long the old state of the account is taken as "the gateway has not acted yet". */
export const ATTEMPT_GRACE_MS = 20_000;
/** How long `connecting` / `disconnected` may last before the panel offers a new code. */
export const CONNECTING_TIMEOUT_MS = 120_000;
/** States a login passes through that may hang: past CONNECTING_TIMEOUT_MS a new code is offered. */
const STUCK_STATES: readonly SessionState[] = ['connecting', 'disconnected'];
/** How long a settled attempt may wait for its first code (the gateway draws one in seconds). */
export const PREPARING_TIMEOUT_MS = 60_000;
const QR_SIZE_PX = 256;
/** Failed answers in a row (404, 503, …) after which polling stops for a manual reload. */
const MAX_FAILURES = 3;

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
  const [attempt, setAttempt] = useState(() => ({
    ...start,
    oldCode: null as string | null,
    settled: false,
  }));
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // Failures in a row (a successful answer resets it), counted once per failed fetch.
  const [failures, setFailures] = useState({ at: 0, count: 0 });
  const now = Date.now();
  const waiting = !attempt.settled && now < attempt.at + ATTEMPT_GRACE_MS;
  const stopped = failures.count >= MAX_FAILURES;
  const qr = useChannelQr(accountId, true, stopped ? 'stop' : waiting ? 'keep' : 'auto');
  const accounts = useChannelAccounts(true);
  const rescan = useRescan(accountId);
  const data = qr.data;
  if (qr.errorUpdatedAt > failures.at && qr.errorUpdatedAt > qr.dataUpdatedAt)
    setFailures({ at: qr.errorUpdatedAt, count: failures.count + 1 });
  else if (qr.dataUpdatedAt > failures.at && failures.count > 0)
    setFailures({ at: qr.dataUpdatedAt, count: 0 });

  // Device-clock deadline of the image on screen, and of the last image seen (a number, not the
  // image), so "expired" can be told after the API stops returning one.
  const current = data?.qr ? Date.parse(data.qr.expiresAt) - data.offsetMs : null;
  const [lastDeadline, setLastDeadline] = useState<number | null>(null);
  if (current !== null && current !== lastDeadline) setLastDeadline(current);
  const deadline = current ?? lastDeadline;
  const live = current !== null && now < current ? data?.qr : undefined;
  /** A live code that was not the one on screen when the attempt started. */
  const newCode = live !== undefined && live !== null && live.expiresAt !== attempt.oldCode;

  // An answer fetched after the attempt started that is not the starting state settles it.
  const fresh =
    data !== undefined &&
    qr.dataUpdatedAt >= attempt.at &&
    (newCode ||
      (!(data.sessionState === 'connected' && attempt.sessionState === 'connected') &&
        (data.sessionState !== attempt.sessionState ||
          data.statusReason !== attempt.statusReason)));
  if (!attempt.settled && fresh) setAttempt({ ...attempt, settled: true });

  // One clock (device time) for the whole stay in the states that may hang: a flip between
  // connecting and disconnected keeps it; entering them, a new live code or a new command resets it.
  const stuckable = data !== undefined && STUCK_STATES.includes(data.sessionState);
  const liveCode = live?.expiresAt ?? null;
  const [stuck, setStuck] = useState({ on: false, code: null as string | null, since: 0 });
  if (stuckable && (!stuck.on || (liveCode !== null && liveCode !== stuck.code)))
    setStuck({ on: true, code: liveCode, since: now });
  else if (!stuckable && stuck.on) setStuck({ on: false, code: null, since: 0 });
  const stuckTooLong = stuck.on && now >= stuck.since + CONNECTING_TIMEOUT_MS;

  // The deadline of the last code drawn in this attempt, and whether it went before that deadline.
  const [shown, setShown] = useState<number | null>(null);
  if (live && current !== shown) setShown(current);
  const [goneEarly, setGoneEarly] = useState(false);
  if (live && goneEarly) setGoneEarly(false);
  else if (!goneEarly && data?.qr === null && shown !== null && now < shown) setGoneEarly(true);
  // Settled in qr_required, nothing to draw and no reason: which wait, on its own clock.
  const plainWait = attempt.settled && data?.sessionState === 'qr_required' && !live;
  const phase =
    !plainWait || data?.statusReason !== null
      ? null
      : goneEarly
        ? ('confirming' as const)
        : shown === null
          ? ('preparing' as const)
          : null;
  const [wait, setWait] = useState({ phase: null as typeof phase, since: 0 });
  if (phase !== wait.phase) setWait({ phase, since: now });
  const waitLimit = phase === 'preparing' ? PREPARING_TIMEOUT_MS : CONNECTING_TIMEOUT_MS;
  const waitTooLong = phase !== null && wait.phase === phase && now >= wait.since + waitLimit;

  useEffect(() => {
    const at = [
      ...(deadline === null ? [] : [deadline, deadline + RENEWAL_GRACE_MS]),
      ...(attempt.settled ? [] : [attempt.at + ATTEMPT_GRACE_MS]),
      ...(stuck.on ? [stuck.since + CONNECTING_TIMEOUT_MS] : []),
      ...(wait.phase === null ? [] : [wait.since + waitLimit]),
    ];
    const timers = at.map((when) => setTimeout(rerender, Math.max(0, when - Date.now()) + 1));
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, [deadline, attempt, stuck, wait, waitLimit]);

  const connected = attempt.settled && data?.sessionState === 'connected';
  useEffect(() => {
    if (connected) void client.invalidateQueries({ queryKey: CHANNEL_KEYS.accounts });
  }, [connected, client]);

  const startAgain = () => {
    // One command at a time: none while one is sent or still within its grace.
    if (rescan.isPending || (!attempt.settled && Date.now() < attempt.at + ATTEMPT_GRACE_MS))
      return;
    const oldCode = data?.qr?.expiresAt ?? null;
    rescan.mutate(false, {
      onSuccess: (account) => {
        setLastDeadline(null);
        setShown(null);
        setGoneEarly(false);
        setStuck((previous) => ({ ...previous, since: Date.now() }));
        setAttempt({ ...attemptFrom(account), oldCode, settled: false });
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
  const reload = () => {
    setFailures({ at: Date.now(), count: 0 });
    void qr.refetch();
  };
  const reason = data?.statusReason ?? null;
  const state = data?.sessionState;
  const expired =
    reason === 'qr_expired' ||
    (!goneEarly && deadline !== null && now >= deadline + RENEWAL_GRACE_MS);
  const loadError =
    qr.error instanceof ApiError && qr.error.status === 503
      ? t('qr.retrying')
      : t(`errors.${channelErrorKey(qr.error)}` as const);

  // One live region for the status line, so each change of state is announced.
  let status: { glyph?: string; text: string } = { text: t('qr.preparing') };
  let before: ReactNode = null;
  let after: ReactNode = null;
  const action = (label: string, onClick: () => void) => (
    <div>
      <Button onClick={onClick}>{label}</Button>
    </div>
  );
  const drawCode = (code: { image: string }) => {
    status = { glyph: '◐', text: t('qr.waiting') };
    before = (
      <>
        <div className="mx-auto rounded-card border border-line bg-surface-raised p-3">
          <img
            alt={t('qr.alt')}
            src={`data:image/png;base64,${code.image}`}
            width={QR_SIZE_PX}
            height={QR_SIZE_PX}
            className="size-64 max-w-full"
          />
        </div>
        {current !== null ? <QrCountdown deadline={current} /> : null}
        <p className="text-sm">{t('qr.instructions')}</p>
      </>
    );
  };
  if (stopped) {
    status = { text: `${t('qr.stopped')} ${loadError}` };
    after = action(t('qr.reload'), reload);
  } else if (attempt.settled && state === 'blocked') {
    status = { glyph: '⚠', text: t('state.blocked') };
    after = <p className="text-sm text-ink-muted">{t('qr.blocked')}</p>;
  } else if (!attempt.settled) {
    if (waiting) status = { text: qr.isError ? loadError : t('qr.preparing') };
    else if (state === 'blocked') {
      status = { glyph: '⚠', text: t('state.blocked') };
      after = <p className="text-sm text-ink-muted">{t('qr.blocked')}</p>;
    } else {
      // The previous command's grace is over: one new command is allowed.
      status = { text: t('qr.noNewCode') };
      after = action(t('retry'), startAgain);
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
  } else if (state === 'connecting' && stuckTooLong) {
    status = { glyph: '⚠', text: t('qr.connectingStuck') };
    after = action(t('qr.newCode'), startAgain);
  } else if (state === 'connecting') {
    status = { glyph: '◐', text: t('qr.connecting') };
  } else if (newCode && live) {
    drawCode(live); // a new code: the reason the account still carries is out of date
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
    after = action(t('qr.newCode'), startAgain);
  } else if (phase === 'confirming') {
    status = waitTooLong
      ? { glyph: '⚠', text: t('qr.confirmingStuck') }
      : { glyph: '◐', text: t('qr.confirming') };
    after = waitTooLong ? (
      action(t('qr.newCode'), startAgain)
    ) : (
      <p className="text-sm text-ink-muted">{t('qr.confirmingHint')}</p>
    );
  } else if (expired) {
    status = { text: t('qr.expired') };
    after = action(t('qr.newCode'), startAgain);
  } else if (live) {
    drawCode(live);
  } else if (phase === 'preparing' && waitTooLong) {
    status = { glyph: '⚠', text: t('qr.preparingStuck') };
    after = action(t('qr.newCode'), startAgain);
  } else if (state === 'disconnected' && stuckTooLong) {
    status = { glyph: '⚠', text: t('qr.connectingStuck') };
    after = action(t('qr.newCode'), startAgain);
  } else if (state === 'disconnected') {
    // Still polled: a rescan passes through here while the gateway makes the code.
    status = { glyph: '⚠', text: t(sessionStateKey(state)) };
  } else if (state === 'taken_over') {
    status = { glyph: '⚠', text: t(sessionStateKey(state)) };
    after = action(t('qr.reload'), reload);
  } else if (qr.isError) {
    status = { text: loadError };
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
