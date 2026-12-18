'use client';
// Consent to view skin photos and metrics in the app. Never calls /clinical: it only reads and
// records the consent. "Later" sends nothing.
import { CLINICAL_ERROR_CODES, PORTAL_CLINICAL_ERROR_CODES } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { t } from '../lib/i18n';
import { ME_KEY, isUnauthenticated } from '../lib/portal/booking';
import { CONSENTS_KEY, useConsents, useRecordConsent } from '../lib/portal/clinical';
import { ApiError } from '../lib/portal/public';
import { CustomerShell } from './customer-shell';
import { GuestTab } from './guest-tab';

function Body({ returnTo }: Readonly<{ returnTo: string }>) {
  const qc = useQueryClient();
  const router = useRouter();
  const query = useConsents();
  const record = useRecordConsent();
  const unauthenticated = query.isError && isUnauthenticated(query.error);

  useEffect(() => {
    // Skip the clinical branch: resetting the failing consents query would refetch it and loop on 401.
    if (unauthenticated) {
      void qc.resetQueries({ queryKey: ME_KEY, predicate: (q) => q.queryKey[2] !== 'clinical' });
    }
  }, [unauthenticated, qc]);

  if (unauthenticated) return <GuestTab tab="lieu-trinh" />;
  if (query.isPending) {
    return (
      <div aria-label={t('consent.loading')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void query.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }
  const data = query.data;
  const version = data.currentTextVersion;
  if (version === null) {
    return (
      <section className="khach-card">
        <p>{t('consent.notReady')}</p>
      </section>
    );
  }
  if (!data.clinicalDataGranted) {
    return (
      <section className="khach-card">
        <p>{t('consent.needSpa')}</p>
        <Link href="/lieu-trinh">{t('consent.backToTreatments')}</Link>
      </section>
    );
  }
  if (data.portalClinicalView?.status === 'granted') {
    return (
      <section className="khach-card">
        <p>{t('consent.alreadyGranted')}</p>
        <Link href={returnTo}>{t('consent.backToTreatments')}</Link>
      </section>
    );
  }

  const code = record.error instanceof ApiError ? record.error.code : null;
  const agree = () => {
    if (record.isPending) return;
    record.mutate(
      { kind: 'portal_clinical_view', status: 'granted', textVersion: version },
      {
        onSuccess: () => router.replace(returnTo),
        onError: (error) => {
          if (
            error instanceof ApiError &&
            error.code === PORTAL_CLINICAL_ERROR_CODES.CONSENT_TEXT_CHANGED
          ) {
            void qc.invalidateQueries({ queryKey: CONSENTS_KEY });
          }
        },
      },
    );
  };
  let failure: 'consent.textChanged' | 'consent.notReady' | 'consent.recordError' | null = null;
  if (record.isError) {
    if (code === PORTAL_CLINICAL_ERROR_CODES.CONSENT_TEXT_CHANGED) failure = 'consent.textChanged';
    else if (code === CLINICAL_ERROR_CODES.CONSENT_TEXT_NOT_CONFIGURED)
      failure = 'consent.notReady';
    else failure = 'consent.recordError';
  }
  return (
    <section className="khach-card">
      <p>{t('consent.lead')}</p>
      <ul className="khach-timeline">
        {(['point1', 'point2', 'point3', 'point4'] as const).map((k) => (
          <li key={k}>{t(`consent.${k}`)}</li>
        ))}
      </ul>
      <p className="khach-description">{t('consent.version', { version })}</p>
      {failure !== null && (
        <p role="alert">
          <strong>{t(failure)}</strong>
        </p>
      )}
      <button className="khach-action" disabled={record.isPending} onClick={agree} type="button">
        {record.isPending ? t('consent.saving') : t('consent.agree')}
      </button>
      <Link href={returnTo}>{t('consent.later')}</Link>
    </section>
  );
}

export function ConsentScreen({ returnTo }: Readonly<{ returnTo: string }>) {
  return (
    <CustomerShell title={t('consent.title')}>
      <Link aria-label={t('consent.back')} className="khach-back" href={returnTo}>
        <span aria-hidden="true">‹</span>
      </Link>
      <Body returnTo={returnTo} />
    </CustomerShell>
  );
}
