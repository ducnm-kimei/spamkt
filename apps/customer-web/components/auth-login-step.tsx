'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { t } from '../lib/i18n';
import { classifyAuthError } from '../lib/portal/auth-errors';
import { phoneOrNull, portalAuth } from '../lib/portal/auth';
import { secondsLeft } from '../lib/portal/auth-flow';

export function AuthLoginStep({
  onRegister,
  onReset,
  returnTo = '/',
}: {
  onRegister: () => void;
  onReset: () => void;
  returnTo?: string;
}) {
  const router = useRouter();
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [lockedUntil, setLockedUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const phoneId = useId();
  const passwordId = useId();
  const errorId = useId();

  useEffect(() => {
    if (lockedUntil === 0) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [lockedUntil]);

  const remaining = secondsLeft(lockedUntil, now);
  const locked = remaining > 0;
  const message = locked
    ? t('auth.countdown', { n: remaining })
    : errorKey !== null
      ? t(errorKey as 'auth.error.proof')
      : null;
  const phoneInvalid = errorKey === 'auth.error.phone';

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || locked) return;
    const normalized = phoneOrNull(phone);
    if (normalized === undefined) {
      setErrorKey('auth.error.phone');
      return;
    }
    setBusy(true);
    setErrorKey(null);
    try {
      await portalAuth().login(normalized, password);
      setPhone('');
      setPassword('');
      router.replace(returnTo);
    } catch (error) {
      const classified = classifyAuthError(error);
      if (classified.kind === 'rateLimited') {
        const at = Date.now();
        setNow(at);
        setLockedUntil(at + (classified.retryAfterSeconds ?? 60) * 1000);
        setErrorKey(null);
      } else if (classified.kind === 'login') {
        setErrorKey('auth.error.login');
      } else {
        setErrorKey(classified.messageKey);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-busy={busy}
      className="khach-card"
      noValidate
      onSubmit={(event) => void handleSubmit(event)}
    >
      <h2 className="khach-section-title" tabIndex={-1}>
        {t('auth.login.submit')}
      </h2>
      <div className="khach-field">
        <label htmlFor={phoneId}>{t('auth.login.phone')}</label>
        <input
          aria-describedby={message !== null ? errorId : undefined}
          aria-invalid={phoneInvalid || undefined}
          autoComplete="tel"
          id={phoneId}
          inputMode="tel"
          onChange={(event) => setPhone(event.target.value)}
          type="tel"
          value={phone}
        />
      </div>
      <div className="khach-field">
        <label htmlFor={passwordId}>{t('auth.login.password')}</label>
        <input
          aria-describedby={message !== null ? errorId : undefined}
          autoComplete="current-password"
          id={passwordId}
          onChange={(event) => setPassword(event.target.value)}
          type="password"
          value={password}
        />
      </div>
      {message !== null && (
        <p className="khach-field-error" id={errorId} role="alert">
          {message}
        </p>
      )}
      <button aria-busy={busy} className="khach-action" disabled={busy || locked} type="submit">
        {t('auth.login.submit')}
      </button>
      <div className="khach-actions">
        <button className="khach-link-button" disabled={busy} onClick={onRegister} type="button">
          {t('auth.login.register')}
        </button>
        <button className="khach-link-button" disabled={busy} onClick={onReset} type="button">
          {t('auth.login.reset')}
        </button>
        <Link className="khach-link-button" href="/dieu-khoan">
          {t('terms.title')}
        </Link>
      </div>
    </form>
  );
}
