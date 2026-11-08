'use client';
// Super Admin login: email, password and the TOTP code in ONE request (there is no password-only
// step and no partial session; PLATFORM_AUTH_* codes, never mixed with a tenant's). Same rules as
// the tenant login: the token goes into the in-memory session only, the password and code are not
// kept after sending, nothing is logged, every failure reads alike. The way in is fixed to
// /quan-tri (no `next`), so there is nothing to redirect elsewhere.
import { PLATFORM_TOTP_DIGITS } from '@spamkt/shared';
import { useRouter } from 'next/navigation';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { AuthFrame } from '@/components/auth/auth-frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { unwrap } from '@/lib/api/client';
import { describeAuthError, type AuthFailure } from '@/lib/auth/auth-errors';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useOnline } from '@/lib/use-online';

export function PlatformLogin() {
  const t = useTranslations('platform');
  const session = useAuthSession();
  const router = useRouter();
  const online = useOnline();
  const ids = { email: useId(), password: useId(), totp: useId(), error: useId(), hint: useId() };
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [reveal, setReveal] = useState(false);
  const [missing, setMissing] = useState<'email' | 'password' | 'code' | null>(null);
  const [failure, setFailure] = useState<AuthFailure | null>(null);
  const [pending, setPending] = useState(false);

  const refs = {
    email: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
    code: useRef<HTMLInputElement>(null),
  };
  const invalid = (field: 'email' | 'password' | 'code') => missing === field || failure !== null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    // navigator.onLine is a hint, not proof: always try, and use it only to word the failure.
    const empty = !email.trim()
      ? 'email'
      : !password
        ? 'password'
        : code.length !== PLATFORM_TOTP_DIGITS
          ? 'code'
          : null;
    if (empty) {
      setMissing(empty);
      refs[empty].current?.focus();
      return;
    }
    setMissing(null);
    setFailure(null);
    setPending(true);
    try {
      const answer = await unwrap(
        session.publicApi().POST('/platform/auth/login', {
          body: { email: email.trim(), password, totpCode: code },
        }),
      );
      session.establish(answer.accessToken);
      router.replace('/quan-tri');
    } catch (error) {
      setFailure(describeAuthError(error));
      setPassword('');
      setCode('');
      refs.password.current?.focus();
    } finally {
      setPending(false);
    }
  };

  const message = failure
    ? failure.kind === 'invalid'
      ? t('errors.invalid')
      : failure.kind === 'tooMany'
        ? failure.minutes === null
          ? t('errors.tooManyUnknown')
          : t('errors.tooMany', { minutes: failure.minutes })
        : online
          ? t('errors.unavailable')
          : t('login.offline')
    : null;

  return (
    <AuthFrame
      title={t('login.title')}
      copy={{
        tagline: t('shell.logoTagline'),
        eyebrow: t('eyebrow'),
        heroTitle: t('login.heroTitle'),
        heroLead: t('shell.lock'),
      }}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.email} className="text-sm font-medium">
            {t('login.email')}
          </label>
          <Input
            id={ids.email}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            ref={refs.email}
            aria-invalid={invalid('email') || undefined}
            aria-describedby={invalid('email') ? ids.error : undefined}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.password} className="text-sm font-medium">
            {t('login.password')}
          </label>
          <div className="relative">
            <Input
              id={ids.password}
              type={reveal ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              className="pr-12"
              ref={refs.password}
              aria-invalid={invalid('password') || undefined}
              aria-describedby={invalid('password') ? ids.error : undefined}
            />
            <Button
              variant="ghost"
              size="icon"
              aria-label={reveal ? t('login.hidePassword') : t('login.showPassword')}
              aria-pressed={reveal}
              onClick={() => setReveal((r) => !r)}
              className="absolute inset-y-0 right-0"
            >
              <span aria-hidden="true">{reveal ? '◉' : '○'}</span>
            </Button>
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.totp} className="text-sm font-medium">
            {t('login.totp')}
          </label>
          <Input
            id={ids.totp}
            value={code}
            onChange={(e) =>
              setCode(e.target.value.replace(/\D/g, '').slice(0, PLATFORM_TOTP_DIGITS))
            }
            inputMode="numeric"
            autoComplete="one-time-code"
            spellCheck={false}
            ref={refs.code}
            aria-invalid={invalid('code') || undefined}
            aria-describedby={invalid('code') ? `${ids.hint} ${ids.error}` : ids.hint}
            className="text-center tracking-[0.5em]"
          />
          <p id={ids.hint} className="text-sm text-ink-muted">
            {t('login.totpHint')}
          </p>
        </div>
        {missing !== null ? (
          <FormError id={ids.error}>{t('login.required')}</FormError>
        ) : message ? (
          <FormError id={ids.error}>{message}</FormError>
        ) : null}
        <Button type="submit" aria-disabled={pending} className="w-full">
          {pending ? t('login.submitting') : t('login.submit')}
        </Button>
      </form>
    </AuthFrame>
  );
}
