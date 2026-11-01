'use client';
// Activation (/kich-hoat) and password reset (/dat-lai-mat-khau): the one-time token comes after "#",
// the user sets a password. The API opens no session (it revokes the old ones), so success sends
// the user to the login page.
//
// Auth-area rules: the token is read once from location.hash and removed from the address bar; it
// and the password live in component state only (never storage, never logged, never in a toast);
// the policy is checked again by the API, which is the authority.
import {
  CREDENTIAL_TOKEN_ERROR_CODES,
  AUTH_ERROR_CODES,
  PASSWORD_MIN_LENGTH,
  passwordPolicyIssues,
} from '@spamkt/shared';
import Link from 'next/link';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { readCredentialToken } from '@/lib/auth/credential-hash';
import { useOnline } from '@/lib/use-online';
import { AuthCard, FormError } from './auth-card';

type Purpose = 'activation' | 'reset';
type Problem =
  | 'mismatch'
  | 'policy'
  | 'invalidLink'
  | 'unavailable'
  | 'offline'
  | { readonly rateLimitedMinutes: number | null };

// Own mapping: this page sets a password, it does not log in, so the login wording does not fit.
function describe(error: unknown, online: boolean): Problem {
  if (error instanceof ApiError) {
    if (error.code === CREDENTIAL_TOKEN_ERROR_CODES.CREDENTIAL_TOKEN_INVALID) return 'invalidLink';
    // A 400 here is a password the policy or the body schema refuses (e.g. too long).
    if (error.code === AUTH_ERROR_CODES.PASSWORD_POLICY || error.status === 400) return 'policy';
    if (error.status === 429)
      return {
        rateLimitedMinutes:
          error.retryAfterSeconds === null
            ? null
            : Math.max(1, Math.ceil(error.retryAfterSeconds / 60)),
      };
    return 'unavailable';
  }
  // No answer at all. navigator.onLine only picks the wording; it never blocks the call.
  return online ? 'unavailable' : 'offline';
}

export function CredentialForm({ purpose }: Readonly<{ purpose: Purpose }>) {
  const t = useTranslations('credential');
  const login = useTranslations('login');
  const session = useAuthSession();
  const online = useOnline();
  const ids = { password: useId(), confirm: useId(), error: useId(), rules: useId() };
  // undefined: not read yet (server render and first client render); null: no usable token.
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [reveal, setReveal] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  // Read once: Strict Mode runs effects twice in development, and the second run would see the
  // already-cleared hash and overwrite the token with null.
  const read = useRef(false);
  useEffect(() => {
    if (read.current) return;
    read.current = true;
    setToken(readCredentialToken(window.location.hash));
    // Keep the token out of history, bookmarks and the address bar once it is in memory. Pass the
    // current state through so Next's router bookkeeping survives.
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.search,
    );
  }, []);

  const strings = { title: t(`${purpose}.title`) };
  const brand = login('brand');
  if (token === undefined)
    return (
      <AuthCard title={strings.title} brand={brand}>
        {null}
      </AuthCard>
    );
  if (done) {
    return (
      <AuthCard title={strings.title} brand={brand}>
        <p role="status">{t(`${purpose}.done`)}</p>
        <LoginLink label={t('toLogin')} />
      </AuthCard>
    );
  }

  if (token === null || problem === 'invalidLink') {
    return (
      <AuthCard title={strings.title} brand={brand}>
        <FormError id={ids.error}>{t('errors.invalidLink')}</FormError>
        <LoginLink label={t('toLogin')} />
      </AuthCard>
    );
  }
  const lengthOk = passwordPolicyIssues(password).every((issue) => issue !== 'PASSWORD_TOO_SHORT');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (passwordPolicyIssues(password).length > 0) return setProblem('policy');
    if (password !== confirm) return setProblem('mismatch');
    setProblem(null);
    setPending(true);
    try {
      const { error, response } = await session
        .publicApi()
        .POST('/auth/credential-token/consume', { body: { token, newPassword: password } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      setPassword('');
      setConfirm('');
      setToken(null);
      setDone(true);
    } catch (caught) {
      setProblem(describe(caught, online));
      setPending(false);
    }
  };

  const message =
    problem === null
      ? null
      : typeof problem === 'string'
        ? t(`errors.${problem}`)
        : problem.rateLimitedMinutes === null
          ? t('errors.rateLimitedUnknown')
          : t('errors.rateLimited', { minutes: problem.rateLimitedMinutes });

  return (
    <AuthCard title={strings.title} brand={brand}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <p className="text-sm text-ink-muted">{t(`${purpose}.lead`)}</p>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.password} className="text-sm font-medium">
            {t('newPassword')}
          </label>
          <div className="relative">
            <Input
              id={ids.password}
              type={reveal ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              className="pr-12"
              aria-describedby={ids.rules}
              aria-invalid={problem === 'policy' || undefined}
            />
            <Button
              variant="ghost"
              size="icon"
              aria-label={reveal ? t('hidePassword') : t('showPassword')}
              aria-pressed={reveal}
              onClick={() => setReveal((r) => !r)}
              className="absolute inset-y-0 right-0"
            >
              <span aria-hidden="true">{reveal ? '◉' : '○'}</span>
            </Button>
          </div>
          <ul id={ids.rules} aria-label={t('rules.title')} className="text-sm text-ink-muted">
            <li>
              <span aria-hidden="true">{lengthOk ? '✓ ' : '✗ '}</span>
              {t('rules.length', { count: PASSWORD_MIN_LENGTH })}
              <span className="sr-only"> ({lengthOk ? t('met') : t('notMet')})</span>
            </li>
            <li>
              <span aria-hidden="true">• </span>
              {t('rules.other')}
            </li>
          </ul>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.confirm} className="text-sm font-medium">
            {t('confirmPassword')}
          </label>
          <Input
            id={ids.confirm}
            type={reveal ? 'text' : 'password'}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
            aria-invalid={problem === 'mismatch' || undefined}
            aria-describedby={problem === 'mismatch' ? ids.error : undefined}
          />
        </div>
        {message ? <FormError id={ids.error}>{message}</FormError> : null}
        <Button type="submit" aria-disabled={pending} className="w-full">
          {pending ? t('submitting') : t(`${purpose}.submit`)}
        </Button>
      </form>
    </AuthCard>
  );
}

function LoginLink({ label }: Readonly<{ label: string }>) {
  return (
    <Link href="/dang-nhap" className={buttonVariants({ className: 'w-full' })}>
      {label}
    </Link>
  );
}
