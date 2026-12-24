'use client';
// "Đổi mật khẩu" on the account tab. Passwords live only in the three inputs: they are cleared
// after a success, never logged and never put in the DOM as text.
import { passwordPolicyIssues, PORTAL_AUTH_ERROR_CODES } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { t } from '../lib/i18n';
import { portalAuth } from '../lib/portal/auth';
import { classifyAuthError } from '../lib/portal/auth-errors';
import { ME_KEY } from '../lib/portal/booking';
import { ApiError } from '../lib/portal/public';

type Notice = { kind: 'error' | 'done'; key: string } | null;

export function ChangePasswordForm({ onForgot }: Readonly<{ onForgot: () => void }>) {
  const queryClient = useQueryClient();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const inFlight = useRef(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    if (current === '') {
      setNotice({ kind: 'error', key: 'account.password.currentInvalid' });
      return;
    }
    if (passwordPolicyIssues(next).length > 0) {
      setNotice({ kind: 'error', key: 'auth.form.passwordPolicy' });
      return;
    }
    if (next !== confirm) {
      setNotice({ kind: 'error', key: 'account.password.mismatch' });
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      await portalAuth().changePassword(current, next);
      setCurrent('');
      setNext('');
      setConfirm('');
      setNotice({ kind: 'done', key: 'account.password.done' });
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.code === PORTAL_AUTH_ERROR_CODES.PORTAL_CURRENT_PASSWORD_INVALID
      ) {
        setCurrent('');
        setNotice({ kind: 'error', key: 'account.password.currentInvalid' });
      } else if (error instanceof ApiError && error.status === 401) {
        void queryClient.resetQueries({ queryKey: ME_KEY });
      } else if (
        error instanceof ApiError &&
        error.status === 400 &&
        error.code === 'BAD_REQUEST'
      ) {
        setNotice({ kind: 'error', key: 'auth.form.passwordPolicy' });
      } else {
        setNotice({ kind: 'error', key: classifyAuthError(error).messageKey });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="khach-card">
      <h2 className="khach-section-title">{t('account.password.title')}</h2>
      <form noValidate onSubmit={(event) => void handleSubmit(event)}>
        <div className="khach-field">
          <label htmlFor="khach-pw-current">{t('account.password.current')}</label>
          <input
            autoComplete="current-password"
            id="khach-pw-current"
            onChange={(event) => setCurrent(event.target.value)}
            type="password"
            value={current}
          />
        </div>
        <div className="khach-field">
          <label htmlFor="khach-pw-next">{t('account.password.next')}</label>
          <input
            autoComplete="new-password"
            id="khach-pw-next"
            onChange={(event) => setNext(event.target.value)}
            type="password"
            value={next}
          />
        </div>
        <div className="khach-field">
          <label htmlFor="khach-pw-confirm">{t('account.password.confirm')}</label>
          <input
            autoComplete="new-password"
            id="khach-pw-confirm"
            onChange={(event) => setConfirm(event.target.value)}
            type="password"
            value={confirm}
          />
        </div>
        {notice?.kind === 'error' && (
          <p className="khach-field-error" role="alert">
            {t(notice.key as 'errors.generic')}
          </p>
        )}
        {notice?.kind === 'done' && <p role="status">{t(notice.key as 'errors.generic')}</p>}
        <button className="khach-action" disabled={busy} type="submit">
          {t(busy ? 'account.password.saving' : 'account.password.submit')}
        </button>
      </form>
      <button className="khach-link-button" onClick={onForgot} type="button">
        {t('account.forgot')}
      </button>
    </section>
  );
}
