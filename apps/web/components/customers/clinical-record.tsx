'use client';
// S3-18i; US-CUS-09; brainstorm §3.11; invariant 7: the skin/health record as the API answered it,
// read only (writing is S3-18j, photos S3-18k). Text is shown as plain text, never as HTML.
import type { ClinicalProfile, CustomerClinical } from '@spamkt/shared';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { clinicalDay } from '@/lib/customers/clinical';

const FIELDS = ['skinCondition', 'allergies', 'contraindications'] as const;

function Assessment({ profile }: Readonly<{ profile: ClinicalProfile | null }>) {
  const t = useTranslations('customers.clinical');
  return (
    <div className="flex flex-col gap-2">
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[minmax(0,10rem)_1fr]">
        {FIELDS.map((field) => {
          const value = profile?.[field] ?? null;
          return (
            <div key={field} className="contents">
              <dt className="text-ink-muted">{t(field)}</dt>
              <dd className="mb-2 whitespace-pre-wrap font-medium text-ink sm:mb-0">
                {value ?? t('empty')}
              </dd>
            </div>
          );
        })}
      </dl>
      {profile ? (
        <p className="text-xs text-ink-muted">
          {t('updatedBy', {
            name: profile.updatedBy.name ?? t('unknownUser'),
            date: clinicalDay(profile.updatedAt),
          })}
        </p>
      ) : null}
    </div>
  );
}

export function ClinicalRecord({ record }: Readonly<{ record: CustomerClinical }>) {
  const t = useTranslations('customers.clinical');
  const ids = useId();
  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby={`${ids}-assessment`} className="flex flex-col gap-2">
        <h2 id={`${ids}-assessment`} className="text-base font-semibold">
          {t('assessment')}
        </h2>
        <Assessment profile={record.profile} />
        {record.mergedProfiles.length > 0 ? (
          <section aria-labelledby={`${ids}-merged`} className="flex flex-col gap-3 pt-2">
            <h3 id={`${ids}-merged`} className="text-sm font-semibold">
              {t('merged')}
            </h3>
            {record.mergedProfiles.map((merged) => (
              <Assessment key={merged.id} profile={merged} />
            ))}
          </section>
        ) : null}
      </section>
      <section aria-labelledby={`${ids}-notes`} className="flex flex-col gap-2">
        <h2 id={`${ids}-notes`} className="text-base font-semibold">
          {t('notes')}
        </h2>
        {record.notes.length === 0 ? (
          <p className="text-sm text-ink-muted">{t('notesEmpty')}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {record.notes.map((note) => (
              <li key={note.id}>
                <p className="whitespace-pre-wrap text-sm text-ink">
                  {t('noteMeta', {
                    date: clinicalDay(note.createdAt, false),
                    author: note.author.name ?? t('unknownUser'),
                    kind: t(`kind.${note.kind}`),
                  })}{' '}
                  {note.body}
                </p>
              </li>
            ))}
          </ul>
        )}
        {record.notesNextCursor === null ? null : (
          <p className="text-xs text-ink-muted">{t('notesMore')}</p>
        )}
      </section>
      <section aria-labelledby={`${ids}-photos`} className="flex flex-col gap-2">
        <h2 id={`${ids}-photos`} className="text-base font-semibold">
          {t('photos')}
        </h2>
        <p className="text-sm text-ink-muted">{t('photoCount', { count: record.photos.length })}</p>
      </section>
    </div>
  );
}
