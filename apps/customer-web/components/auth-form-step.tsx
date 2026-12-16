'use client';

import {
  passwordPolicyIssues,
  type PortalAuthPurpose,
  type PortalAuthRegisterRequest,
} from '@spamkt/shared';
import Link from 'next/link';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { t } from '../lib/i18n';
import { classifyAuthError } from '../lib/portal/auth-errors';
import { portalAuth } from '../lib/portal/auth';
import { secondsLeft } from '../lib/portal/auth-flow';
import { publicErrorKind, usePublicHome, type PublicHome } from '../lib/portal/public';
import { termsFor } from '../lib/terms';
import { UnavailableNotice } from './customer-shell';

export interface FormStepProps {
  purpose: PortalAuthPurpose;
  ticket: string;
  home: PublicHome;
  onDone: (purpose: PortalAuthPurpose) => void;
  onAccountExists: () => void;
  onTermsOutdated: () => void;
  onProof?: () => void;
}

export function FormStep({
  purpose,
  ticket,
  home,
  onDone,
  onAccountExists,
  onTermsOutdated,
  onProof,
}: FormStepProps) {
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [noticeKey, setNoticeKey] = useState<string | null>(null);
  const [lockedUntil, setLockedUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const fullNameId = useId();
  const passwordId = useId();
  const acceptId = useId();
  const errorId = useId();

  useEffect(() => {
    if (lockedUntil === 0) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [lockedUntil]);

  const remaining = secondsLeft(lockedUntil, now);
  const locked = remaining > 0;
  const termsVersion = home.spa.termsVersion;
  const terms =
    purpose === 'register' && termsVersion !== null
      ? termsFor(termsVersion, home.spa.displayName)
      : null;
  const notOpen = purpose === 'register' && termsVersion === null;
  const termsUnavailable = purpose === 'register' && termsVersion !== null && terms === null;
  const formBlocked = notOpen || termsUnavailable;
  const message = locked
    ? t('auth.countdown', { n: remaining })
    : noticeKey !== null
      ? t(noticeKey as 'auth.error.proof')
      : null;
  const passwordInvalid = noticeKey === 'auth.form.passwordPolicy';

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || locked || formBlocked) return;
    if (purpose === 'register' && !accepted) return;
    if (passwordPolicyIssues(password).length > 0) {
      setNoticeKey('auth.form.passwordPolicy');
      return;
    }
    setBusy(true);
    setNoticeKey(null);
    try {
      if (purpose === 'reset') {
        await portalAuth().reset(ticket, password);
        setPassword('');
        onDone('reset');
      } else {
        if (terms === null) return;
        const body: PortalAuthRegisterRequest = {
          ticket,
          fullName,
          password,
          termsVersion: terms.version,
          acceptTerms: true,
        };
        await portalAuth().register(body);
        setPassword('');
        onDone('register');
      }
    } catch (error) {
      const classified = classifyAuthError(error);
      if (classified.kind === 'termsOutdated') {
        onTermsOutdated();
        setAccepted(false);
        setNoticeKey('auth.error.termsOutdated');
      } else if (classified.kind === 'registerUnavailable') {
        setNoticeKey('auth.error.registerUnavailable');
      } else if (classified.kind === 'phone') {
        setNoticeKey('auth.form.invalid');
      } else if (classified.kind === 'accountExists') {
        onAccountExists();
      } else if (classified.kind === 'proof') {
        if (onProof) onProof();
        else setNoticeKey('auth.error.proof');
      } else if (classified.kind === 'rateLimited') {
        const at = Date.now();
        setNow(at);
        setLockedUntil(at + (classified.retryAfterSeconds ?? 60) * 1000);
        setNoticeKey(null);
      } else {
        setNoticeKey(classified.messageKey);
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
        {purpose === 'reset' ? t('auth.login.reset') : t('auth.login.register')}
      </h2>
      {notOpen && (
        <p className="khach-field-error" role="alert">
          {t('auth.form.notOpen')}
        </p>
      )}
      {termsUnavailable && (
        <p className="khach-field-error" role="alert">
          {t('terms.unavailable')}
        </p>
      )}
      {purpose === 'register' && (
        <div className="khach-field">
          <label htmlFor={fullNameId}>{t('auth.form.fullName')}</label>
          <input
            aria-describedby={message !== null ? errorId : undefined}
            autoComplete="name"
            disabled={formBlocked || busy || locked}
            id={fullNameId}
            onChange={(event) => setFullName(event.target.value)}
            type="text"
            value={fullName}
          />
        </div>
      )}
      <div className="khach-field">
        <label htmlFor={passwordId}>
          {purpose === 'reset' ? t('auth.form.newPassword') : t('auth.form.password')}
        </label>
        <input
          aria-describedby={message !== null ? errorId : undefined}
          aria-invalid={passwordInvalid || undefined}
          autoComplete="new-password"
          disabled={formBlocked || busy || locked}
          id={passwordId}
          onChange={(event) => setPassword(event.target.value)}
          type="password"
          value={password}
        />
      </div>
      {purpose === 'register' && (
        <div className="khach-field">
          <label htmlFor={acceptId}>
            <input
              checked={accepted}
              disabled={formBlocked || busy || locked}
              id={acceptId}
              onChange={(event) => setAccepted(event.target.checked)}
              type="checkbox"
            />{' '}
            {t('auth.form.accept')}
          </label>
          <Link href="/dieu-khoan" rel="noopener" target="_blank">
            {t('terms.read')}
          </Link>
        </div>
      )}
      {message !== null && (
        <p className="khach-field-error" id={errorId} role="alert">
          {message}
        </p>
      )}
      <button
        aria-busy={busy}
        className="khach-action"
        disabled={busy || locked || formBlocked || (purpose === 'register' && !accepted)}
        type="submit"
      >
        {purpose === 'reset' ? t('auth.form.resetSubmit') : t('auth.form.registerSubmit')}
      </button>
    </form>
  );
}

export function TermsView() {
  const home = usePublicHome();

  if (home.isPending) {
    return (
      <div aria-label={t('guest.loading')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  }

  if (home.isError) {
    const kind = publicErrorKind(home.error);
    if (kind === 'unavailable' || kind === 'notFound') return <UnavailableNotice />;
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>
            {t(
              kind === 'network'
                ? 'errors.network'
                : kind === 'rateLimited'
                  ? 'errors.rateLimited'
                  : 'errors.generic',
            )}
          </strong>
        </p>
        <button className="khach-action" onClick={() => void home.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }

  if (home.data === undefined) return null;
  const data = home.data;
  const terms = termsFor(data.spa.termsVersion, data.spa.displayName);
  if (terms === null) {
    return (
      <section className="khach-card">
        <p>{t('terms.unavailable')}</p>
      </section>
    );
  }

  return (
    <article className="khach-card">
      <h2 className="khach-section-title" tabIndex={-1}>
        {data.spa.displayName}
      </h2>
      <p>{t('terms.version', { v: terms.version })}</p>
      {terms.draft && (
        <div className="khach-banner" role="note">
          {t('terms.draft')}
        </div>
      )}
      <ol className="khach-terms">
        {terms.clauses.map((clause) => (
          <li key={clause.title}>
            <strong>{clause.title}</strong> {clause.body}
          </li>
        ))}
      </ol>
    </article>
  );
}
