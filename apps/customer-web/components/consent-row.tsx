'use client';
// Account row for the skin-data view consent: shows the state and lets the customer withdraw.
// Independent of the layout (S13-07 only places it). Never calls /clinical.
import Link from 'next/link';
import { useRef, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { useConsents, useRecordConsent } from '../lib/portal/clinical';

export function ConsentRow() {
  const query = useConsents();
  const record = useRecordConsent();
  const [confirming, setConfirming] = useState(false);
  const inFlight = useRef(false);

  if (query.isPending || query.isError) return null;
  const data = query.data;
  if (typeof data?.clinicalViewAllowed !== 'boolean') return null;

  const status = data.portalClinicalView?.status ?? null;
  const withdraw = () => {
    if (record.isPending || inFlight.current) return;
    inFlight.current = true;
    // Promise-based: still settles after record.reset() unsubscribes the observer.
    record
      .mutateAsync({ kind: 'portal_clinical_view', status: 'withdrawn' })
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        inFlight.current = false;
      });
  };

  let state: string;
  let action: ReactNode = null;
  if (status === 'granted') {
    state = t('accountConsent.granted');
    action = confirming ? null : (
      <button className="khach-action" onClick={() => setConfirming(true)} type="button">
        {t('accountConsent.withdraw')}
      </button>
    );
  } else if (!data.clinicalDataGranted) {
    state = t('accountConsent.needSpa');
  } else {
    state = t(status === 'withdrawn' ? 'accountConsent.withdrawn' : 'accountConsent.none');
    action = <Link href="/dong-y">{t('accountConsent.agree')}</Link>;
  }

  return (
    <section className="khach-card khach-consent-row">
      <h2 className="khach-section-title">{t('accountConsent.label')}</h2>
      <p>{state}</p>
      {action}
      {confirming && status === 'granted' && (
        <div aria-label={t('accountConsent.confirmTitle')} role="group">
          <p>
            <strong>{t('accountConsent.confirmTitle')}</strong>
          </p>
          <p>{t('accountConsent.confirmBody')}</p>
          {record.isError && <p role="alert">{t('accountConsent.error')}</p>}
          <button
            className="khach-action"
            disabled={record.isPending}
            onClick={withdraw}
            type="button"
          >
            {t('accountConsent.confirmYes')}
          </button>
          <button
            className="khach-install-later"
            onClick={() => {
              setConfirming(false);
              record.reset();
            }}
            type="button"
          >
            {t('accountConsent.confirmNo')}
          </button>
        </div>
      )}
    </section>
  );
}
