'use client';
// The 6-digit portal code stays in this component's state only: never in the query cache, storage,
// URL or a toast. It appears only after a `customer.portal_code_view` user clicks "Xem mã", and is
// hidden again after 30 s, on "Ẩn mã", when `active` turns false or on unmount.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import { portalErrorKeyOf, revealPortalCode, type PortalErrorKey } from '@/lib/customers/portal';

const REVEAL_MS = 30_000;

export function MaskedCode({ masked }: Readonly<{ masked: string }>) {
  const t = useTranslations('customerPortalStaff.reveal');
  return (
    <>
      <span aria-hidden="true">{masked}</span>
      <span className="sr-only">{t('masked')}</span>
    </>
  );
}

export function PortalCodeReveal({
  customerId,
  codeId,
  active,
}: Readonly<{ customerId: string; codeId: string; active: boolean }>) {
  const t = useTranslations('customerPortalStaff');
  const me = useMe();
  const session = useAuthSession();
  const { toast } = useToast();
  const epoch = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PortalErrorKey | null>(null);

  const clearTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };

  useEffect(() => {
    if (!active) return;
    return () => {
      epoch.current += 1;
      clearTimer();
      setCode(null);
      setBusy(false);
      setError(null);
    };
  }, [active, codeId]);

  if (!me.data || !can(me.data, 'customer.portal_code_view')) return null;

  const hide = () => {
    epoch.current += 1;
    clearTimer();
    setCode(null);
  };

  const reveal = async () => {
    if (busy) return;
    const mine = epoch.current;
    setBusy(true);
    setError(null);
    try {
      const next = await revealPortalCode(session.api(), customerId, codeId);
      if (mine !== epoch.current) return;
      setCode(next.code);
      clearTimer();
      timer.current = setTimeout(hide, REVEAL_MS);
    } catch (failure) {
      if (mine !== epoch.current) return;
      const key = portalErrorKeyOf(failure);
      setError(key);
      if (key === 'codeUnavailable' || key === 'unavailable') hide();
    } finally {
      if (mine === epoch.current) setBusy(false);
    }
  };

  const copy = async () => {
    if (code === null) return;
    try {
      await navigator.clipboard.writeText(code);
      toast({ title: t('reveal.copied') });
    } catch {
      toast({ title: t('reveal.copyFailed'), kind: 'error' });
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {code === null ? (
        <Button variant="outline" aria-disabled={busy} onClick={() => void reveal()}>
          {t('reveal.button')}
        </Button>
      ) : (
        <>
          <p aria-live="off" className="font-mono text-3xl tracking-widest text-ink">
            {code}
          </p>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => void copy()}>
              {t('reveal.copy')}
            </Button>
            <Button variant="outline" onClick={hide}>
              {t('reveal.hide')}
            </Button>
          </div>
        </>
      )}
      {error ? <FormError id="portal-reveal-error">{t(`errors.${error}`)}</FormError> : null}
    </div>
  );
}
