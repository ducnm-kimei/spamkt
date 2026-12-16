'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { PortalQr } from '@/components/customers/portal-qr';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import {
  PORTAL_STAFF_KEYS,
  issuePortalCode,
  type PortalCodeResult,
  type PortalStatus,
} from '@/lib/customers/portal';

type ErrorKey =
  'noPhone' | 'phoneRequired' | 'notApplicable' | 'limited' | 'unavailable' | 'generic';

function errorKeyOf(error: unknown): ErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 409) {
    if (error.code === 'PORTAL_CUSTOMER_NO_PHONE') return 'noPhone';
    if (error.code === 'PORTAL_PHONE_REQUIRED') return 'phoneRequired';
    if (error.code === 'PORTAL_CODE_NOT_APPLICABLE') return 'notApplicable';
    return 'generic';
  }
  if (error.status === 429) return 'limited';
  if (error.status === 403 || error.status === 404) return 'unavailable';
  return 'generic';
}

function formatCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

function clock(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

export function PortalCodeDialog({
  customerId,
  status,
  open,
  onClose,
}: Readonly<{
  customerId: string;
  status: PortalStatus;
  open: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('customerPortalStaff');
  const session = useAuthSession();
  const client = useQueryClient();
  const selectId = useId();
  const codeRef = useRef<HTMLParagraphElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const [selected, setSelected] = useState('');
  const [result, setResult] = useState<PortalCodeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorKey | null>(null);
  const [expired, setExpired] = useState(false);
  const [confirmAgain, setConfirmAgain] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const purpose: 'reset' | 'register' = status.hasAccount ? 'reset' : 'register';
  const phones = status.phones;
  const firstPhone = phones[0];

  useEffect(() => {
    if (open) return;
    setSelected('');
    setResult(null);
    setBusy(false);
    setError(null);
    setExpired(false);
    setConfirmAgain(false);
    setNow(Date.now());
  }, [open]);

  useEffect(() => {
    if (result === null) return;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current >= new Date(result.expiresAt).getTime()) {
        setResult(null);
        setExpired(true);
      }
    };
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [result]);

  useEffect(() => {
    if (result !== null) codeRef.current?.focus();
  }, [result]);

  const create = async () => {
    if (busy || phones.length === 0) return;
    setBusy(true);
    setError(null);
    setExpired(false);
    try {
      const phoneIdentityId = phones.length > 1 ? selected || firstPhone?.identityId : undefined;
      const body = phoneIdentityId !== undefined ? { purpose, phoneIdentityId } : { purpose };
      const next = await issuePortalCode(session.api(), customerId, body);
      if (!openRef.current) return;
      setResult(next);
      setNow(Date.now());
    } catch (failure) {
      if (!openRef.current) return;
      const key = errorKeyOf(failure);
      setError(key);
      if (key === 'unavailable') {
        void client.invalidateQueries({ queryKey: PORTAL_STAFF_KEYS.status(customerId) });
      }
    } finally {
      setBusy(false);
    }
  };

  const expiresAt = result ? new Date(result.expiresAt).getTime() : 0;
  const remainingSeconds = result ? (expiresAt - now) / 1000 : 0;
  const link = result ? new URL('/khach/', window.location.origin).href : '';

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => !next && onClose()}
        title={t('dialog.title')}
        description={t(`dialog.${purpose}`)}
        footer={
          <Button
            aria-disabled={busy || phones.length === 0}
            onClick={() => {
              if (result !== null) setConfirmAgain(true);
              else void create();
            }}
          >
            {result !== null ? t('dialog.again') : t('dialog.create')}
          </Button>
        }
      >
        {phones.length === 0 ? (
          <Notice tone="warning">{t('dialog.noPhone')}</Notice>
        ) : phones.length === 1 ? (
          <div className="flex flex-col gap-0.5">
            <p className="text-sm font-medium">{t('dialog.phone')}</p>
            <p className="text-sm text-ink-muted">{firstPhone?.masked}</p>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <label htmlFor={selectId} className="text-sm font-medium">
              {t('dialog.phone')}
            </label>
            <select
              id={selectId}
              value={selected || firstPhone?.identityId || ''}
              onChange={(event) => setSelected(event.target.value)}
              className="h-11 rounded-control border border-line bg-surface-raised px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
            >
              {phones.map((phone) => (
                <option key={phone.identityId} value={phone.identityId}>
                  {phone.masked}
                </option>
              ))}
            </select>
          </div>
        )}

        {result !== null ? (
          <div className="flex flex-col gap-2">
            <p
              ref={codeRef}
              tabIndex={-1}
              aria-label={result.code}
              className="font-mono text-3xl font-bold tracking-widest text-ink select-all"
            >
              {formatCode(result.code)}
            </p>
            <p className="text-sm text-ink-muted">{t('dialog.once')}</p>
            <p className="text-sm text-ink-muted">{t('dialog.linked')}</p>
            <p aria-live="off" className="text-sm text-ink-muted">
              {t('dialog.remaining', { time: clock(remainingSeconds) })}
            </p>
            <PortalQr value={link} label={t('dialog.qrLabel')} />
            <p className="text-sm font-medium">{t('dialog.link')}</p>
            <a
              href={link}
              className="text-sm break-all text-ink-muted underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
            >
              {link}
            </a>
          </div>
        ) : null}

        {expired ? (
          <Notice tone="warning" live>
            {t('dialog.expired')}
          </Notice>
        ) : null}

        {error !== null ? (
          <FormError id="portal-code-error">{t(`errors.${error}`)}</FormError>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={confirmAgain}
        title={t('dialog.againTitle')}
        body={t('dialog.againBody')}
        confirmLabel={t('dialog.again')}
        pending={busy}
        onClose={() => setConfirmAgain(false)}
        onConfirm={() => {
          if (busy) return;
          setConfirmAgain(false);
          void create();
        }}
      />
    </>
  );
}
