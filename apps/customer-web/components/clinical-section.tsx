'use client';
// Skin profile, metrics, notes and photos of one package. Gated twice: the consents decide whether
// /clinical is called at all (each call writes an audit entry), and the data is dropped from the
// cache when the view unmounts or the tab is hidden. Never touches browser storage or logs.
import { CLINICAL_ERROR_CODES } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useCallback, useEffect, useRef } from 'react';
import { t } from '../lib/i18n';
import { ME_KEY, isUnauthenticated } from '../lib/portal/booking';
import {
  CONSENTS_KEY,
  purgeClinicalViews,
  useClinical,
  useConcealOnHide,
  useConsents,
} from '../lib/portal/clinical';
import { dayOfInstant, formatDate } from '../lib/portal/package-view';
import { ApiError } from '../lib/portal/public';
import { GuestTab } from './guest-tab';
import { PhotoGrid, type ViewerPhoto } from './photo-viewer';

const REFRESH_MIN_MS = 30_000;
const PIGMENT_KEYS = {
  low: 'clinical.pigmentLevel.low',
  medium: 'clinical.pigmentLevel.medium',
  high: 'clinical.pigmentLevel.high',
} as const;

function Locked({ packageId }: Readonly<{ packageId: string }>) {
  return (
    <section className="khach-card">
      <p>{t('clinical.locked')}</p>
      <Link className="khach-action" href={`/dong-y?goi=${packageId}`}>
        {t('clinical.unlock')}
      </Link>
    </section>
  );
}

function ClinicalBody({ packageId }: Readonly<{ packageId: string }>) {
  const qc = useQueryClient();
  const onConceal = useCallback(() => void purgeClinicalViews(qc), [qc]);
  const [concealed, reveal] = useConcealOnHide(onConceal);
  const query = useClinical(packageId, !concealed);
  const lastRefresh = useRef(0);

  useEffect(
    () => () => {
      void purgeClinicalViews(qc);
    },
    [qc],
  );

  const error = query.isError ? query.error : null;
  const unauthenticated = error !== null && isUnauthenticated(error);
  const consentRequired =
    error instanceof ApiError &&
    error.status === 403 &&
    error.code === CLINICAL_ERROR_CODES.CONSENT_REQUIRED;

  useEffect(() => {
    if (unauthenticated) {
      void qc.resetQueries({ queryKey: ME_KEY, predicate: (q) => q.queryKey[2] !== 'clinical' });
    }
  }, [unauthenticated, qc]);
  useEffect(() => {
    if (consentRequired) void qc.invalidateQueries({ queryKey: CONSENTS_KEY });
  }, [consentRequired, qc]);

  const { refetch } = query;
  const onExpired = useCallback(() => {
    const now = Date.now();
    if (now - lastRefresh.current < REFRESH_MIN_MS) return;
    lastRefresh.current = now;
    void refetch();
  }, [refetch]);
  const onReload = useCallback(() => void refetch(), [refetch]);

  if (concealed) {
    return (
      <section className="khach-card" role="status">
        <p>{t('clinical.concealed')}</p>
        <button className="khach-action" onClick={reveal} type="button">
          {t('clinical.reveal')}
        </button>
      </section>
    );
  }
  if (unauthenticated) return <GuestTab tab="lieu-trinh" />;
  if (query.isPending) {
    return (
      <div aria-label={t('clinical.loading')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  }
  if (consentRequired) return <Locked packageId={packageId} />;
  if (error !== null) {
    if (error instanceof ApiError && error.status === 404) {
      return (
        <section className="khach-card" role="status">
          <p>
            <strong>{t('treatments.notFound')}</strong>
          </p>
        </section>
      );
    }
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('clinical.error')}</strong>
        </p>
        <button className="khach-action" onClick={() => void refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }

  if (query.data === undefined) return null;
  const { profile, sessions } = query.data;
  if (profile === null && sessions.length === 0) {
    return (
      <section className="khach-card">
        <p>{t('clinical.empty')}</p>
      </section>
    );
  }
  const profileRows = profile
    ? (
        [
          ['clinical.skinCondition', profile.skinCondition],
          ['clinical.allergies', profile.allergies],
          ['clinical.contraindications', profile.contraindications],
        ] as const
      ).filter((row): row is readonly [(typeof row)[0], string] => row[1] !== null)
    : [];
  return (
    <>
      {profileRows.length > 0 && (
        <section className="khach-card">
          <h3 className="khach-section-title">{t('clinical.profile')}</h3>
          {profileRows.map(([key, value]) => (
            <p key={key}>
              <strong>{t(key)}:</strong> {value}
            </p>
          ))}
        </section>
      )}
      {sessions.map((session) => {
        const photos: ViewerPhoto[] = session.photos.map((photo) => ({
          id: photo.id,
          label: t(photo.kind === 'before' ? 'clinical.photoBefore' : 'clinical.photoAfter', {
            date: photo.takenOn ? formatDate(photo.takenOn) : dayOfInstant(photo.createdAt),
          }),
          url: photo.url,
          expiresAt: photo.expiresAt,
        }));
        return (
          <section className="khach-card" key={session.appointmentId}>
            <h3 className="khach-section-title">
              {t('clinical.sessionAt', { date: dayOfInstant(session.startsAt) })}
            </h3>
            {session.metrics && (
              <>
                <p>{t('clinical.skinScore', { score: session.metrics.skinScore })}</p>
                <p>
                  {t('clinical.pigment', {
                    level: t(PIGMENT_KEYS[session.metrics.pigmentLevel]),
                  })}
                </p>
              </>
            )}
            {session.notes.map((note) => (
              <p key={note.id}>{note.body}</p>
            ))}
            {photos.length > 0 && (
              <PhotoGrid onExpired={onExpired} onReload={onReload} photos={photos} />
            )}
          </section>
        );
      })}
    </>
  );
}

export function ClinicalSection({ packageId }: Readonly<{ packageId: string }>) {
  const consents = useConsents();
  let body;
  if (consents.isPending) {
    body = (
      <div aria-label={t('clinical.loading')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  } else if (consents.isError) {
    if (isUnauthenticated(consents.error)) return null;
    body = (
      <section className="khach-card" role="status">
        <p>{t('clinical.consentsError')}</p>
        <button className="khach-action" onClick={() => void consents.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  } else if (!consents.data.clinicalDataGranted) {
    body = (
      <section className="khach-card">
        <p>{t('consent.needSpa')}</p>
      </section>
    );
  } else if (!consents.data.clinicalViewAllowed) {
    body = <Locked packageId={packageId} />;
  } else {
    body = <ClinicalBody packageId={packageId} />;
  }
  return (
    <section aria-labelledby="khach-clinical-t">
      <h2 className="khach-section-title" id="khach-clinical-t">
        {t('clinical.title')}
      </h2>
      {body}
    </section>
  );
}
