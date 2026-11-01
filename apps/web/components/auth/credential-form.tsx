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
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { describeAuthError, type AuthFailure } from '@/lib/auth/auth-errors';
import { readCredentialToken } from '@/lib/auth/credential-hash';
import { useOnline } from '@/lib/use-online';
import { AuthCard, FormError } from './auth-card';
import { errorText } from './password-step';

type Purpose = 'activation' | 'reset';
type Problem = 'mismatch' | 'policy' | 'invalidLink' | AuthFailure;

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

  useEffect(() => {
    setToken(readCredentialToken(window.location.hash));
    // Keep the token out of history, bookmarks and the address bar once it is in memory.
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }, []);

  const strings = { title: t(`${purpose}.title`) };
  const brand = login('brand');
  if (token === undefined)
    return (
      <AuthCard title={strings.title} brand={brand}>
        {null}
      </AuthCard>
    );
  if (token === null || problem === 'invalidLink') {
    return (
      <AuthCard title={strings.title} brand={brand}>
        <FormError id={ids.error}>{t('errors.invalidLink')}</FormError>
        <LoginLink label={t('toLogin')} />
      </AuthCard>
    );
  }
  if (done) {
    return (
      <AuthCard title={strings.title} brand={brand}>
        <p role="status">{t(`${purpose}.done`)}</p>
        <LoginLink label={t('toLogin')} />
      </AuthCard>
    );
  }

  const lengthOk = passwordPolicyIssues(password).every((issue) => issue !== 'PASSWORD_TOO_SHORT');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || !online) return;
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
      setDone(true);
    } catch (caught) {
      if (
        caught instanceof ApiError &&
        caught.code === CREDENTIAL_TOKEN_ERROR_CODES.CREDENTIAL_TOKEN_INVALID
      ) {
        setProblem('invalidLink');
      } else if (caught instanceof ApiError && caught.code === AUTH_ERROR_CODES.PASSWORD_POLICY) {
        setProblem('policy');
      } else {
        setProblem(describeAuthError(caught));
      }
      setPending(false);
    }
  };

  const message =
    problem === null
      ? null
      : typeof problem === 'string'
        ? t(`errors.${problem}`)
        : errorText(login, problem);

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
        {!online ? (
          <p role="status" className="text-sm font-medium">
            {login('offline')}
          </p>
        ) : null}
        <Button type="submit" aria-disabled={pending || !online} className="w-full">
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
