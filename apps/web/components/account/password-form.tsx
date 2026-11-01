'use client';
// Change my password (POST /me/password). The API revokes every other session and keeps this one.
// Passwords live in state only and are emptied after every attempt that reached the server.
import { AUTH_ERROR_CODES, passwordPolicyIssues, PASSWORD_MIN_LENGTH } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FormError } from '@/components/auth/auth-card';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { Section } from './account-page';
import { SESSIONS_KEY } from './sessions-panel';

type Failure =
  | 'required'
  | 'mismatch'
  | 'policy'
  | 'current'
  | 'unchanged'
  | 'concurrent'
  | 'generic'
  | { minutes: number | null };

function failureOf(error: unknown): Failure {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case AUTH_ERROR_CODES.CURRENT_PASSWORD_INVALID:
      return 'current';
    case AUTH_ERROR_CODES.PASSWORD_POLICY:
      return 'policy';
    case AUTH_ERROR_CODES.PASSWORD_UNCHANGED:
      return 'unchanged';
    case AUTH_ERROR_CODES.PASSWORD_CHANGED_CONCURRENTLY:
      return 'concurrent';
    case AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS:
      return {
        minutes:
          error.retryAfterSeconds === null
            ? null
            : Math.max(1, Math.ceil(error.retryAfterSeconds / 60)),
      };
    default:
      return 'generic';
  }
}

export function PasswordForm() {
  const t = useTranslations('account.password');
  const session = useAuthSession();
  const client = useQueryClient();
  const ids = { current: useId(), next: useId(), confirm: useId(), error: useId(), rule: useId() };
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [reveal, setReveal] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setDone(false);
    if (current === '' || next === '') return setFailure('required');
    if (passwordPolicyIssues(next).length > 0) return setFailure('policy');
    if (next !== confirm) return setFailure('mismatch');
    setFailure(null);
    setPending(true);
    try {
      const { error, response } = await session
        .api()
        .POST('/me/password', { body: { currentPassword: current, newPassword: next } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      setDone(true);
      setReveal(false); // the next password must not appear in clear text
      // The API signed every other device out: reload the list instead of showing them.
      void client.invalidateQueries({ queryKey: SESSIONS_KEY });
      setCurrent('');
      setNext('');
      setConfirm('');
    } catch (caught) {
      setFailure(failureOf(caught));
      if (
        !(caught instanceof ApiError) ||
        caught.code !== AUTH_ERROR_CODES.CURRENT_PASSWORD_INVALID
      )
        setCurrent('');
    }
    setPending(false);
  };

  const message =
    failure === null
      ? null
      : typeof failure === 'string'
        ? t(`errors.${failure}`)
        : failure.minutes === null
          ? t('errors.tooManyUnknown')
          : t('errors.tooMany', { minutes: failure.minutes });
  const type = reveal ? 'text' : 'password';
  const invalid = (...kinds: Failure[]) =>
    (failure !== null && kinds.includes(failure)) || undefined;

  return (
    <Section title={t('title')}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.current} className="text-sm font-medium">
            {t('current')}
          </label>
          <Input
            id={ids.current}
            type={type}
            value={current}
            onChange={(e) => {
              setDone(false);
              setCurrent(e.target.value);
            }}
            autoComplete="current-password"
            aria-invalid={invalid('current', 'required')}
            aria-describedby={invalid('current', 'required') ? ids.error : undefined}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.next} className="text-sm font-medium">
            {t('new')}
          </label>
          <Input
            id={ids.next}
            type={type}
            value={next}
            onChange={(e) => {
              setDone(false);
              setNext(e.target.value);
            }}
            autoComplete="new-password"
            aria-invalid={invalid('policy', 'unchanged')}
            aria-describedby={`${ids.rule}${invalid('policy', 'unchanged') ? ` ${ids.error}` : ''}`}
          />
          <p id={ids.rule} className="text-sm text-ink-muted">
            {t('rule', { count: PASSWORD_MIN_LENGTH })}
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.confirm} className="text-sm font-medium">
            {t('confirm')}
          </label>
          <Input
            id={ids.confirm}
            type={type}
            value={confirm}
            onChange={(e) => {
              setDone(false);
              setConfirm(e.target.value);
            }}
            autoComplete="new-password"
            aria-invalid={invalid('mismatch')}
            aria-describedby={invalid('mismatch') ? ids.error : undefined}
          />
        </div>
        <Button
          variant="link"
          size="sm"
          aria-pressed={reveal}
          onClick={() => setReveal((r) => !r)}
          className="self-start px-0"
        >
          {reveal ? t('hide') : t('show')}
        </Button>
        {message ? <FormError id={ids.error}>{message}</FormError> : null}
        {done ? (
          <p role="status" className="text-sm font-medium">
            {t('done')}
          </p>
        ) : null}
        <Button type="submit" aria-disabled={pending} className="self-start">
          {pending ? t('submitting') : t('submit')}
        </Button>
      </form>
    </Section>
  );
}
