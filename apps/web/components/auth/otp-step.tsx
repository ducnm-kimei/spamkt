'use client';
import { ApiError, unwrap } from '@/lib/api/client';
import {
  OTP_CODE_LENGTH,
  OTP_CODE_TTL_SECONDS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_RESENDS,
} from '@spamkt/shared';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { describeAuthError, type AuthFailure } from '@/lib/auth/auth-errors';
import { useOnline } from '@/lib/use-online';
import { FormError } from './auth-card';
import { errorText } from './password-step';

export interface Challenge {
  readonly id: string;
  /** Epoch ms at which the code stops being valid. */
  readonly expiresAt: number;
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function OtpStep({
  challenge,
  onLoggedIn,
  onRestart,
}: Readonly<{
  challenge: Challenge;
  onLoggedIn: (accessToken: string) => void;
  onRestart: (reason: 'otpExpired' | 'tooManyWrong' | null) => void;
}>) {
  const t = useTranslations('login');
  const session = useAuthSession();
  const online = useOnline();
  const ids = { code: useId(), error: useId() };
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState('');
  const [expiresAt, setExpiresAt] = useState(challenge.expiresAt);
  const [now, setNow] = useState(() => Date.now());
  const [wrong, setWrong] = useState(0);
  const [resends, setResends] = useState(0);
  const [failure, setFailure] = useState<AuthFailure | null>(null);
  const [tooShort, setTooShort] = useState(false);
  const [resent, setResent] = useState(false);
  const [pending, setPending] = useState(false);

  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remaining = expiresAt - now;
  useEffect(() => {
    if (remaining <= 0) onRestart('otpExpired');
  }, [remaining, onRestart]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || !online) return;
    if (code.length !== OTP_CODE_LENGTH) return setTooShort(true);
    setTooShort(false);
    setFailure(null);
    setResent(false);
    setPending(true);
    try {
      const answer = await unwrap(
        session.publicApi().POST('/auth/otp/verify', { body: { challengeId: challenge.id, code } }),
      );
      onLoggedIn(answer.accessToken);
    } catch (error) {
      const next = describeAuthError(error);
      if (next.kind === 'invalid' && wrong + 1 >= OTP_MAX_ATTEMPTS)
        return onRestart('tooManyWrong');
      if (next.kind === 'invalid') setWrong(wrong + 1);
      setFailure(next);
      setCode('');
      setPending(false);
      input.current?.focus();
    }
  };

  const resend = async () => {
    if (pending || !online || resends >= OTP_MAX_RESENDS) return;
    setFailure(null);
    setResent(false);
    setPending(true);
    try {
      const { error, response } = await session
        .publicApi()
        .POST('/auth/otp/resend', { body: { challengeId: challenge.id } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      setResends(resends + 1);
      setExpiresAt(Date.now() + OTP_CODE_TTL_SECONDS * 1000);
      setNow(Date.now());
      setResent(true);
    } catch (error) {
      const next = describeAuthError(error);
      if (next.kind === 'invalid') return onRestart('otpExpired');
      if (next.kind === 'resendLimit') setResends(OTP_MAX_RESENDS);
      setFailure(next);
    }
    setPending(false);
  };

  const left = OTP_MAX_RESENDS - resends;
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <p className="text-sm text-ink-muted">{t('otp.lead')}</p>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.code} className="text-sm font-medium">
          {t('otp.code')}
        </label>
        <Input
          ref={input}
          id={ids.code}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, OTP_CODE_LENGTH))}
          inputMode="numeric"
          autoComplete="one-time-code"
          // No maxLength: a pasted "481 903" would lose its last digit; onChange keeps the digits.
          spellCheck={false}
          aria-invalid={tooShort || !!failure || undefined}
          aria-describedby={tooShort || failure ? ids.error : undefined}
          className="text-center tracking-[0.5em]"
        />
      </div>
      {tooShort ? (
        <FormError id={ids.error}>{t('otp.codeRequired')}</FormError>
      ) : failure ? (
        <FormError id={ids.error}>
          {failure.kind === 'invalid' ? t('otp.errors.invalid') : errorText(t, failure)}
        </FormError>
      ) : null}
      <p className="text-sm text-ink-muted">
        {t('otp.expiresIn', { time: formatClock(remaining) })}
      </p>
      {resent ? (
        <p role="status" className="text-sm">
          {t('otp.resent')}
        </p>
      ) : null}
      {!online ? (
        <p role="status" className="text-sm font-medium">
          {t('offline')}
        </p>
      ) : null}
      <Button type="submit" aria-disabled={pending || !online} className="w-full">
        {pending ? t('otp.submitting') : t('otp.submit')}
      </Button>
      <Button
        variant="outline"
        aria-disabled={pending || !online || left <= 0}
        onClick={() => void resend()}
        className="w-full"
      >
        {left > 0 ? t('otp.resend', { count: left }) : t('otp.resendNone')}
      </Button>
      <Button variant="link" size="sm" onClick={() => onRestart(null)} className="self-start px-0">
        {t('otp.back')}
      </Button>
    </form>
  );
}
