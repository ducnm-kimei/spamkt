'use client';

import { useId, useState, type Dispatch, type FormEvent } from 'react';
import { t } from '../lib/i18n';
import { classifyAuthError } from '../lib/portal/auth-errors';
import { phoneOrNull, portalAuth } from '../lib/portal/auth';
import { usePublicBranches } from '../lib/portal/public';
import { ContactSheet } from './contact-sheet';
import {
  MAX_WRONG_CODES,
  secondsLeft,
  type AuthAction,
  type AuthState,
} from '../lib/portal/auth-flow';

interface StepProps {
  state: AuthState;
  now: number;
  dispatch: Dispatch<AuthAction>;
}

export function PhoneStep({ state, now, dispatch }: StepProps) {
  const [phone, setPhone] = useState(state.phone);
  const [busy, setBusy] = useState(false);
  const phoneId = useId();
  const remaining = secondsLeft(state.lockedUntil, now);
  const locked = remaining > 0;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || locked || state.purpose === null) return;
    const normalized = phoneOrNull(phone);
    if (normalized === undefined) {
      dispatch({ type: 'failed', messageKey: 'auth.error.phone' });
      return;
    }
    setBusy(true);
    dispatch({ type: 'clearNotice' });
    try {
      await portalAuth().start(normalized, state.purpose);
      dispatch({ type: 'codeSent', phone: normalized, now });
    } catch (error) {
      const classified = classifyAuthError(error);
      if (classified.kind === 'rateLimited') {
        dispatch({
          type: 'limited',
          now,
          seconds: classified.retryAfterSeconds ?? 60,
        });
      } else {
        dispatch({ type: 'failed', messageKey: classified.messageKey });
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
        {t('auth.login.phone')}
      </h2>
      <p className="khach-note">{t('auth.phone.requirement')}</p>
      <div className="khach-field">
        <label htmlFor={phoneId}>{t('auth.login.phone')}</label>
        <input
          autoComplete="tel"
          id={phoneId}
          inputMode="tel"
          onChange={(event) => setPhone(event.target.value)}
          type="tel"
          value={phone}
        />
      </div>
      {locked && (
        <p className="khach-field-error" role="alert">
          {t('auth.countdown', { n: remaining })}
        </p>
      )}
      <button aria-busy={busy} className="khach-action" disabled={busy || locked} type="submit">
        {t('auth.phone.submit')}
      </button>
      <div className="khach-actions">
        <button
          className="khach-link-button"
          disabled={busy}
          onClick={() => dispatch({ type: 'backToLogin' })}
          type="button"
        >
          {t('auth.phone.back')}
        </button>
      </div>
    </form>
  );
}

function CodeHelp({ visible }: Readonly<{ visible: boolean }>) {
  const branches = usePublicBranches(visible);
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const list = branches.data?.branches ?? [];
  return (
    <>
      <div aria-live="polite">
        {visible && (
          <section aria-labelledby={titleId} className="khach-card">
            <h3 className="khach-section-title" id={titleId}>
              {t('auth.code.help.title')}
            </h3>
            <p>{t('auth.code.help.body')}</p>
            {list.length > 0 && (
              <button className="khach-action" onClick={() => setOpen(true)} type="button">
                {t('auth.code.help.open')}
              </button>
            )}
          </section>
        )}
      </div>
      {visible && list.length > 0 && (
        <ContactSheet branches={list} onClose={() => setOpen(false)} open={open} />
      )}
    </>
  );
}

export function CodeStep({ state, now, dispatch }: StepProps) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const codeId = useId();
  const remainingResend = secondsLeft(state.resendAt, now);
  const remainingLock = secondsLeft(state.lockedUntil, now);
  const tooManyWrong = state.wrong >= MAX_WRONG_CODES;
  const purpose = state.purpose;
  const verifyDisabled = busy || tooManyWrong || remainingLock > 0 || purpose === null;
  const resendDisabled = resending || remainingResend > 0 || remainingLock > 0 || purpose === null;

  async function handleVerify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (verifyDisabled || purpose === null) return;
    setBusy(true);
    dispatch({ type: 'clearNotice' });
    try {
      const result = await portalAuth().verify(state.phone, purpose, code);
      dispatch({ type: 'verified', ticket: result.ticket, purpose: result.purpose });
    } catch (error) {
      const classified = classifyAuthError(error);
      if (classified.kind === 'proof') {
        dispatch({ type: 'wrongCode' });
      } else if (classified.kind === 'rateLimited') {
        dispatch({
          type: 'limited',
          now,
          seconds: classified.retryAfterSeconds ?? 60,
        });
      } else {
        dispatch({ type: 'failed', messageKey: classified.messageKey });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleResend() {
    if (resendDisabled || purpose === null) return;
    setResending(true);
    dispatch({ type: 'clearNotice' });
    try {
      await portalAuth().start(state.phone, purpose);
      dispatch({ type: 'resendOk', now });
    } catch (error) {
      const classified = classifyAuthError(error);
      if (classified.kind === 'rateLimited') {
        dispatch({
          type: 'limited',
          now,
          seconds: classified.retryAfterSeconds ?? 60,
        });
      } else {
        dispatch({ type: 'failed', messageKey: classified.messageKey });
      }
    } finally {
      setResending(false);
    }
  }

  return (
    <>
      <form
        aria-busy={busy}
        className="khach-card"
        noValidate
        onSubmit={(event) => void handleVerify(event)}
      >
        <h2 className="khach-section-title" tabIndex={-1}>
          {t('auth.code.label')}
        </h2>
        <p>{t('auth.code.neutral')}</p>
        <div className="khach-field">
          <label htmlFor={codeId}>{t('auth.code.label')}</label>
          <input
            autoComplete="one-time-code"
            id={codeId}
            inputMode="numeric"
            maxLength={6}
            onChange={(event) => setCode(event.target.value)}
            value={code}
          />
        </div>
        {remainingLock > 0 && (
          <p className="khach-field-error" role="alert">
            {t('auth.countdown', { n: remainingLock })}
          </p>
        )}
        {tooManyWrong && (
          <p className="khach-field-error" role="alert">
            {t('auth.code.locked')}
          </p>
        )}
        <button aria-busy={busy} className="khach-action" disabled={verifyDisabled} type="submit">
          {t('auth.code.submit')}
        </button>
        <div className="khach-actions">
          <button
            aria-disabled={resendDisabled}
            className="khach-link-button"
            onClick={() => void handleResend()}
            type="button"
          >
            {remainingResend > 0
              ? t('auth.code.resendIn', { n: remainingResend })
              : t('auth.code.resend')}
          </button>
          <span>{t('auth.code.lockHint')}</span>
        </div>
      </form>
      <CodeHelp visible={remainingResend === 0 && purpose !== null} />
    </>
  );
}
