'use client';
// S3-18j; US-CUS-09; brainstorm §3.12; invariants 2, 7, 8: "Sửa đánh giá chuyên môn". Sends the
// version read plus the changed fields (emptied = cleared); errors never repeat what was typed; a
// conflict offers a reload (one more audited read) that refills the form.
import { CLINICAL_TEXT_MAX, type ClinicalProfile, type CustomerClinical } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import {
  CLINICAL_FIELDS,
  CLINICAL_KEY,
  clinicalProfilePatch,
  clinicalWriteProblem,
  type ClinicalDraft,
  type ClinicalWriteProblem,
  useUpdateClinicalProfile,
} from '@/lib/customers/clinical';

const AREA =
  'min-h-24 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-2 aria-invalid:border-danger';
export const tooLong = (s: string) => [...s.trim()].length > CLINICAL_TEXT_MAX;

/** A labelled clinical text field with its "n/4000" counter (code points, like the API); over the
 * limit it is marked invalid and the form does not send. */
export function ClinicalArea({
  label,
  value,
  onChange,
}: Readonly<{ label: string; value: string; onChange: (v: string) => void }>) {
  const t = useTranslations('customers.clinical.edit');
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <textarea
        id={id}
        value={value}
        className={AREA}
        aria-invalid={tooLong(value)}
        aria-describedby={`${id}-count`}
        onChange={(event) => onChange(event.target.value)}
      />
      <span
        id={`${id}-count`}
        className={tooLong(value) ? 'text-xs text-danger' : 'text-xs text-ink-muted'}
      >
        {t('count', { count: String([...value].length), max: String(CLINICAL_TEXT_MAX) })}
      </span>
    </div>
  );
}

type FormProps = Readonly<{ customerId: string; profile: ClinicalProfile | null }>;

export function ClinicalProfileForm({
  open,
  onOpenChange,
  ...props
}: FormProps & Readonly<{ open: boolean; onOpenChange: (open: boolean) => void }>) {
  const t = useTranslations('customers.clinical.edit');
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('title')}>
      {/* Only while open: each opening starts from the record as read; nothing typed is kept. */}
      {open ? <ProfileForm {...props} onClose={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}

function ProfileForm({ customerId, profile, onClose }: FormProps & { onClose: () => void }) {
  const t = useTranslations('customers.clinical');
  const client = useQueryClient();
  const update = useUpdateClinicalProfile(customerId);
  const initial = (from: ClinicalProfile | null) =>
    Object.fromEntries(CLINICAL_FIELDS.map((f) => [f, from?.[f] ?? ''])) as ClinicalDraft;
  const [draft, setDraft] = useState(() => initial(profile));
  const [problem, setProblem] = useState<ClinicalWriteProblem | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending || CLINICAL_FIELDS.some((f) => tooLong(draft[f]))) return;
    const body = clinicalProfilePatch(profile, draft);
    if (body === null) return onClose();
    setProblem(null);
    update.mutate(body, {
      onSuccess: () => {
        update.reset();
        onClose();
      },
      onError: (error) => setProblem(clinicalWriteProblem(error)),
    });
  };
  const reload = async () => {
    const key = [...CLINICAL_KEY(customerId), 'record'];
    await client.invalidateQueries({ queryKey: key });
    // Refill from the record just read; its version is the one the next save sends.
    setDraft(initial(client.getQueryData<CustomerClinical>(key)?.profile ?? null));
    setProblem(null);
  };
  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      <p className="text-sm text-ink-muted">{t('edit.hint')}</p>
      {CLINICAL_FIELDS.map((field) => (
        <ClinicalArea
          key={field}
          label={t(field)}
          value={draft[field]}
          onChange={(value) => setDraft((current) => ({ ...current, [field]: value }))}
        />
      ))}
      {problem !== null ? (
        <Notice tone="danger" live>
          <p>{t(`edit.error.${problem}`)}</p>
          {problem === 'conflict' ? (
            <Button variant="outline" className="mt-2" onClick={() => void reload()}>
              {t('edit.reload')}
            </Button>
          ) : null}
        </Notice>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={onClose}>
          {t('edit.cancel')}
        </Button>
        <Button type="submit" aria-disabled={update.isPending}>
          {t('edit.save')}
        </Button>
      </div>
    </form>
  );
}
