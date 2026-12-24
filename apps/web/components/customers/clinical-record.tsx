'use client';
// S3-18i; US-CUS-09; brainstorm §3.11; invariant 7: the skin/health record as the API answered it,
// as plain text, never as HTML (photos: S3-18k, clinical-photos.tsx). S3-18j (§3.12; invariants 2, 3, 8): writing needs
// customer.clinical.note (the server checks again); notes are append-only; older notes are read
// (one audited view per page) only on "Tải thêm".
import type { ClinicalProfile, CustomerClinical } from '@spamkt/shared';
import { Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ClinicalNoteForm } from '@/components/customers/clinical-note-form';
import { ClinicalPhotos } from '@/components/customers/clinical-photos';
import { ClinicalProfileForm } from '@/components/customers/clinical-profile-form';
import { ClinicalSessionMetrics } from '@/components/customers/clinical-session-metrics';
import { ClinicalVisibilityToggle } from '@/components/customers/clinical-visibility-toggle';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { can, useMe } from '@/lib/auth/use-me';
import { CLINICAL_FIELDS, clinicalDay, useOlderClinicalNotes } from '@/lib/customers/clinical';

function Assessment({ profile }: Readonly<{ profile: ClinicalProfile | null }>) {
  const t = useTranslations('customers.clinical');
  return (
    <div className="flex flex-col gap-2">
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[minmax(0,10rem)_1fr]">
        {CLINICAL_FIELDS.map((field) => {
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
  const me = useMe();
  const canNote = me.data !== undefined && can(me.data, 'customer.clinical.note');
  const id = record.customerId;
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  // The cursor "Tải thêm" was pressed for: a record read again after a write brings a new cursor,
  // which folds the older pages away instead of reading them again.
  const [askedFor, setAskedFor] = useState<string | null>(null);
  const cursor = askedFor !== null && askedFor === record.notesNextCursor ? askedFor : null;
  const older = useOlderClinicalNotes(id, cursor);
  const notes = new Map(record.notes.map((n) => [n.id, n]));
  for (const page of cursor === null ? [] : (older.data?.pages ?? []))
    for (const n of page.items) if (!notes.has(n.id)) notes.set(n.id, n);
  // While the first older page loads (or failed) the button stays, to be pressed again.
  const hasMore =
    cursor === null ? record.notesNextCursor !== null : !older.data || older.hasNextPage;
  const loadMore = () => {
    if (older.isFetching) return;
    if (cursor === null) setAskedFor(record.notesNextCursor);
    else void (older.data ? older.fetchNextPage() : older.refetch());
  };
  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby={`${ids}-assessment`} className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id={`${ids}-assessment`} className="text-base font-semibold">
            {t('assessment')}
          </h2>
          {canNote ? (
            <Button variant="outline" aria-label={t('edit.title')} onClick={() => setEditing(true)}>
              {t('edit.open')}
            </Button>
          ) : null}
        </div>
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
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id={`${ids}-notes`} className="text-base font-semibold">
            {t('notes')}
          </h2>
          {canNote && !adding ? (
            <Button variant="outline" onClick={() => setAdding(true)}>
              <Plus aria-hidden="true" />
              {t('note.title')}
            </Button>
          ) : null}
        </div>
        {canNote && adding ? (
          <ClinicalNoteForm customerId={id} onClose={() => setAdding(false)} />
        ) : null}
        {record.notes.length === 0 ? (
          <p className="text-sm text-ink-muted">{t('notesEmpty')}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {[...notes.values()].map((note) => (
              <li key={note.id} className="flex flex-col items-start gap-1">
                <p className="whitespace-pre-wrap text-sm text-ink">
                  {t('noteMeta', {
                    date: clinicalDay(note.createdAt, false),
                    author: note.author.name ?? t('unknownUser'),
                    kind: t(`kind.${note.kind}`),
                  })}{' '}
                  {note.body}
                </p>
                <ClinicalVisibilityToggle
                  customerId={id}
                  itemKind="note"
                  itemId={note.id}
                  visibility={note.visibility}
                  label={t('visibility.noteLabel', {
                    date: clinicalDay(note.createdAt, false),
                    kind: t(`kind.${note.kind}`),
                  })}
                />
              </li>
            ))}
          </ul>
        )}
        {older.isError && cursor !== null ? (
          <Notice tone="danger" live>
            {t('note.moreError')}
          </Notice>
        ) : null}
        {hasMore ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-xs text-ink-muted">{t('notesMore')}</p>
            <Button variant="outline" aria-disabled={older.isFetching} onClick={loadMore}>
              {t('note.more')}
            </Button>
          </div>
        ) : null}
      </section>
      <ClinicalSessionMetrics customerId={id} metrics={record.metrics} />
      <section aria-labelledby={`${ids}-photos`} className="flex flex-col gap-2">
        <h2 id={`${ids}-photos`} className="text-base font-semibold">
          {t('photos.title')}
        </h2>
        <ClinicalPhotos customerId={id} photos={record.photos} />
      </section>
      {canNote ? (
        <ClinicalProfileForm
          customerId={id}
          profile={record.profile}
          open={editing}
          onOpenChange={setEditing}
        />
      ) : null}
    </div>
  );
}
