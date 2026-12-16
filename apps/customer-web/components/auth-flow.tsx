'use client';

import type { PortalAuthPurpose } from '@spamkt/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { portalAuth } from '../lib/portal/auth';
import { initialState, reduce } from '../lib/portal/auth-flow';
import { PUBLIC_KEYS, publicErrorKind, usePublicHome } from '../lib/portal/public';
import { RETURN_PARAM, safeReturnPath } from '../lib/return-flow';
import { CodeStep, PhoneStep } from './auth-code-steps';
import { FormStep } from './auth-form-step';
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

function AuthFlowInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const returnPath = safeReturnPath(searchParams.get(RETURN_PARAM));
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
    if (me.isSuccess) router.replace(returnPath);
  }, [me.isSuccess, router, returnPath]);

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
  if (state.step === 'done') return null;
  if (home.data === undefined) return null;
  const homeData = home.data;

  const returnToPhoneWithProof = () => {
    const purpose = state.purpose;
    dispatch({ type: 'backToLogin' });
    if (purpose !== null) dispatch({ type: 'choose', purpose });
    dispatch({ type: 'failed', messageKey: 'auth.error.proof' });
  };

  const done = (donePurpose: PortalAuthPurpose) => {
    if (donePurpose === 'reset') {
      dispatch({ type: 'backToLogin' });
      dispatch({ type: 'failed', messageKey: 'auth.resetDone' });
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ['portal', 'me'] });
    router.replace(returnPath);
  };

  let step: ReactNode = null;
  switch (state.step) {
    case 'login':
      step = (
        <AuthLoginStep
          onRegister={() => dispatch({ type: 'choose', purpose: 'register' })}
          onReset={() => dispatch({ type: 'choose', purpose: 'reset' })}
          returnTo={returnPath}
        />
      );
      break;
    case 'phone':
      step = <PhoneStep dispatch={dispatch} now={now} state={state} />;
      break;
    case 'code':
      step = <CodeStep dispatch={dispatch} now={now} state={state} />;
      break;
    case 'form':
      if (state.purpose !== null && state.ticket !== null) {
        step = (
          <FormStep
            home={homeData}
            onAccountExists={() => {
              dispatch({ type: 'backToLogin' });
              dispatch({ type: 'failed', messageKey: 'auth.error.accountExists' });
            }}
            onDone={done}
            onProof={returnToPhoneWithProof}
            onTermsOutdated={() => {
              void queryClient.invalidateQueries({ queryKey: PUBLIC_KEYS.home });
            }}
            purpose={state.purpose}
            ticket={state.ticket}
          />
        );
      }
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

export function AuthFlow() {
  return (
    <Suspense fallback={<Skeleton />}>
      <AuthFlowInner />
    </Suspense>
  );
}
