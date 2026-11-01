'use client';
// Login: step 1 password, step 2 one-time code when the tenant asks for it (API answers
// status "otp_required"). This component owns the step and the way out; the steps own their forms.
//
// Auth-area rules kept here: the access token goes straight into the in-memory session, never into
// storage or the URL; the password is dropped from state the moment it is sent; nothing is logged;
// the redirect target comes only from safeNextPath(); errors are read through ApiError/ApiProblem
// codes (lib/auth/auth-errors.ts), never from server text.
import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { safeNextPath } from '@/lib/auth/safe-next';
import { AuthCard } from './auth-card';
import { OtpStep, type Challenge } from './otp-step';
import { PasswordStep } from './password-step';

type Notice = 'otpExpired' | 'tooManyWrong' | null;

export function LoginFlow() {
  const t = useTranslations('login');
  const session = useAuthSession();
  const router = useRouter();
  const next = safeNextPath(useSearchParams().get('next'));
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const finish = (accessToken: string) => {
    session.establish(accessToken);
    router.replace(next);
  };

  if (challenge) {
    return (
      <AuthCard title={t('otp.title')} brand={t('brand')}>
        <OtpStep
          challenge={challenge}
          onLoggedIn={finish}
          onRestart={(reason) => {
            setNotice(reason);
            setChallenge(null);
          }}
        />
      </AuthCard>
    );
  }
  return (
    <AuthCard title={t('title')} brand={t('brand')}>
      <PasswordStep
        notice={
          notice === null ? null : t(notice === 'otpExpired' ? 'otp.expired' : 'otp.tooManyWrong')
        }
        onLoggedIn={finish}
        onOtpRequired={(next) => {
          setNotice(null);
          setChallenge(next);
        }}
      />
    </AuthCard>
  );
}
