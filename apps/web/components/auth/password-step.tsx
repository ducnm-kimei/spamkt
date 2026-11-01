'use client';
import { ApiError, INVALID_RESPONSE } from '@/lib/api/client';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { describeAuthError, type AuthFailure } from '@/lib/auth/auth-errors';
import { serverOffsetMs } from '@/lib/auth/server-clock';
import { useOnline } from '@/lib/use-online';
import { FormError } from './auth-card';
import type { Challenge } from './otp-step';

export function PasswordStep({
  notice,
  onLoggedIn,
  onOtpRequired,
}: Readonly<{
  notice: string | null;
  onLoggedIn: (accessToken: string) => void;
  onOtpRequired: (challenge: Challenge) => void;
}>) {
  const t = useTranslations('login');
  const session = useAuthSession();
  const online = useOnline();
  const ids = { identifier: useId(), password: useId(), error: useId(), forgot: useId() };
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [fieldError, setFieldError] = useState<'identifier' | 'password' | null>(null);
  const [failure, setFailure] = useState<AuthFailure | null>(null);
  const [pending, setPending] = useState(false);
  const [showForgot, setShowForgot] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (identifier.trim() === '') return setFieldError('identifier');
    if (password === '') return setFieldError('password');
    setFieldError(null);
    setFailure(null);
    setPending(true);
    try {
      const { data, error, response } = await session
        .publicApi()
        .POST('/auth/login', { body: { identifier: identifier.trim(), password } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      if (data === undefined) throw ApiError.fromResponse(response, null, INVALID_RESPONSE);
      const answer = data;
      if ('status' in answer) {
        setPassword(''); // the password is not needed again: the code step starts from scratch
        onOtpRequired({
          id: answer.challengeId,
          expiresAt: Date.parse(answer.expiresAt),
          serverOffset: serverOffsetMs(response),
        });
      } else {
        onLoggedIn(answer.accessToken);
      }
    } catch (error) {
      setFailure(describeAuthError(error));
      setPassword('');
      setPending(false);
    }
  };

  const message = failure && errorText(t, failure, online);
  const describedBy = (field: 'identifier' | 'password') =>
    fieldError === field || (failure && field === 'password') ? ids.error : undefined;

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      {notice ? (
        <p role="status" className="text-sm text-ink-muted">
          {notice}
        </p>
      ) : null}
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.identifier} className="text-sm font-medium">
          {t('identifier')}
        </label>
        <Input
          id={ids.identifier}
          value={identifier}
          onChange={(e) => setIdentifier(e.target.value)}
          // Digits get the phone keypad; an email (any letter or @) the normal keyboard.
          inputMode={/^[\d\s+().-]*$/.test(identifier) ? 'tel' : 'email'}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={fieldError === 'identifier' || undefined}
          aria-describedby={describedBy('identifier')}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.password} className="text-sm font-medium">
          {t('password')}
        </label>
        <div className="relative">
          <Input
            id={ids.password}
            type={reveal ? 'text' : 'password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            className="pr-12"
            aria-invalid={fieldError === 'password' || !!failure || undefined}
            aria-describedby={describedBy('password')}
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
      </div>
      {fieldError ? (
        <FormError id={ids.error}>
          {t(fieldError === 'identifier' ? 'identifierRequired' : 'passwordRequired')}
        </FormError>
      ) : message ? (
        <FormError id={ids.error}>{message}</FormError>
      ) : null}
      <Button type="submit" aria-disabled={pending} className="w-full">
        {pending ? t('submitting') : t('submit')}
      </Button>
      <div>
        <Button
          variant="link"
          size="sm"
          aria-expanded={showForgot}
          aria-controls={ids.forgot}
          onClick={() => setShowForgot((v) => !v)}
          className="px-0"
        >
          {t('forgot')}
        </Button>
        {showForgot ? (
          <p id={ids.forgot} className="text-sm text-ink-muted">
            {t('forgotBody')}
          </p>
        ) : null}
      </div>
    </form>
  );
}

export function errorText(
  t: ReturnType<typeof useTranslations<'login'>>,
  failure: AuthFailure,
  online = true,
): string {
  // navigator.onLine can be wrong (VPN, captive portal), so it never blocks a call; it only picks the
  // wording once a call has failed with no answer from the server.
  if (failure.kind === 'unavailable' && !online) return t('offline');
  switch (failure.kind) {
    case 'invalid':
      return t('errors.invalid');
    case 'tooMany':
      return failure.minutes === null
        ? t('errors.tooManyUnknown')
        : t('errors.tooMany', { minutes: failure.minutes });
    case 'unknownHost':
      return t('errors.unknownHost');
    case 'resendLimit':
      return t('otp.errors.resendLimit');
    case 'unavailable':
      return t('errors.unavailable');
  }
}
