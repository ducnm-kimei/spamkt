'use client';

import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { portalAuth } from '../lib/portal/auth';
import { initialState, reduce } from '../lib/portal/auth-flow';
import { publicErrorKind, usePublicHome } from '../lib/portal/public';
import { CodeStep, PhoneStep } from './auth-code-steps';
import { AuthLoginStep } from './auth-login-step';
import { UnavailableNotice } from './customer-shell';

function Skeleton() {
  return (
    <div aria-label={t('guest.loading')} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function noticeText(key: string): string {
  return t(key as 'auth.error.proof');
}

export function AuthFlow() {
  const router = useRouter();
  const home = usePublicHome();
  const me = useQuery({
    queryKey: ['portal', 'me'],
    queryFn: () => portalAuth().me(),
    enabled: home.isSuccess,
  });
  const [state, dispatch] = useReducer(reduce, initialState);
  const [now, setNow] = useState(() => Date.now());
  const stepRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (me.isSuccess) router.replace('/');
  }, [me.isSuccess, router]);

  useEffect(() => {
    stepRef.current?.querySelector<HTMLElement>('h2')?.focus();
  }, [state.step]);

  if (home.isPending) return <Skeleton />;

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

  if (me.isPending) return <Skeleton />;
  if (me.isSuccess) return null;
  if (state.step === 'form' || state.step === 'done') return null;

  let step: ReactNode = null;
  switch (state.step) {
    case 'login':
      step = (
        <AuthLoginStep
          onRegister={() => dispatch({ type: 'choose', purpose: 'register' })}
          onReset={() => dispatch({ type: 'choose', purpose: 'reset' })}
        />
      );
      break;
    case 'phone':
      step = <PhoneStep dispatch={dispatch} now={now} state={state} />;
      break;
    case 'code':
      step = <CodeStep dispatch={dispatch} now={now} state={state} />;
      break;
  }

  return (
    <div ref={stepRef}>
      <div aria-live="polite" className={state.notice !== null ? 'khach-field-error' : undefined}>
        {state.notice !== null ? noticeText(state.notice) : ''}
      </div>
      {step}
    </div>
  );
}
