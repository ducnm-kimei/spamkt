'use client';
// S3-18j; US-CUS-09; brainstorm §3.10, §3.12; invariants 2, 3, 7, 8: "Thêm ghi chú". Append-only
// (nothing edits or deletes a note); branches are those the customer.clinical.note scope reaches
// (the server checks again); the field is emptied after a save; no toast or error repeats the text.
import { CLINICAL_NOTE_KINDS, type ClinicalNoteCreate } from '@spamkt/shared';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ClinicalArea, tooLong } from '@/components/customers/clinical-profile-form';
import { SELECT_CLASS } from '@/components/customers/custom-field-input';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { useMe } from '@/lib/auth/use-me';
import {
  clinicalWriteProblem,
  type ClinicalWriteProblem,
  useAddClinicalNote,
} from '@/lib/customers/clinical';
import { editBranchOptions } from '@/lib/customers/model';
import { useCustomerSummary } from '@/lib/inbox/customer';

type Kind = ClinicalNoteCreate['kind'];

export function ClinicalNoteForm({
  customerId,
  onClose,
}: Readonly<{ customerId: string; onClose: () => void }>) {
  const t = useTranslations('customers.clinical');
  const { toast } = useToast();
  const me = useMe();
  // The page has the profile cached; `enabled` false only reads it, it never asks.
  const primaryId = useCustomerSummary(customerId, false).data?.primaryBranch?.id;
  const branches = me.data ? editBranchOptions(me.data, 'customer.clinical.note') : [];
  const add = useAddClinicalNote(customerId);
  const ids = useId();
  const [kind, setKind] = useState<Kind>('doctor_note');
  const [body, setBody] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [problem, setProblem] = useState<ClinicalWriteProblem | 'empty' | null>(null);
  const branchId =
    picked ?? (branches.some((b) => b.id === primaryId) ? primaryId : branches[0]?.id) ?? '';

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (add.isPending || branchId === '' || tooLong(body)) return;
    if (body.trim() === '') return setProblem('empty');
    setProblem(null);
    add.mutate(
      { kind, body: body.trim(), branchId },
      {
        onSuccess: () => {
          // Nothing of the note stays here: neither the field nor the mutation that carried it.
          setBody('');
          add.reset();
          toast({ title: t('note.saved') });
        },
        onError: (error) => {
          const next = clinicalWriteProblem(error);
          // No consent: the record is dropped (useClinicalWrite) and the tab says so.
          if (next === 'noConsent') return onClose();
          setProblem(next);
        },
      },
    );
  };
  const select = (key: 'kind' | 'branch', value: string, onChange: (v: string) => void) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={`${ids}-${key}`} className="text-sm font-medium">
        {t(`note.${key}`)}
      </label>
      <select
        id={`${ids}-${key}`}
        value={value}
        className={SELECT_CLASS}
        onChange={(event) => onChange(event.target.value)}
      >
        {key === 'kind'
          ? CLINICAL_NOTE_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`kind.${k}`)}
              </option>
            ))
          : branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
      </select>
    </div>
  );
  return (
    <form
      noValidate
      aria-label={t('note.title')}
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-control border border-line p-3"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {select('kind', kind, (v) => setKind(v as Kind))}
        {select('branch', branchId, setPicked)}
      </div>
      <ClinicalArea label={t('note.body')} value={body} onChange={setBody} />
      <p className="text-xs text-ink-muted">{t('note.appendOnly')}</p>
      {problem !== null ? (
        <Notice tone="danger" live>
          {problem === 'empty' ? t('note.empty') : t(`edit.error.${problem}`)}
        </Notice>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {/* Locked while saving: closing then reopening could send the append-only note twice. */}
        <Button variant="outline" aria-disabled={add.isPending} onClick={onClose}>
          {t('note.close')}
        </Button>
        <Button type="submit" aria-disabled={add.isPending || branchId === ''}>
          {t('note.save')}
        </Button>
      </div>
    </form>
  );
}
