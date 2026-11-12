'use client';
// S3-17h; US-INB-10; brainstorm §3.8; invariants 2, 3: pick a staff member to add or to take over.
// The list is only GET …/assignees/candidates (the server's suggestions; the write checks again).
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { SearchBox } from '@/components/ui/search-box';
import {
  assigneeErrorKey,
  useAddAssignee,
  useAssigneeCandidates,
  useTransferAssignee,
  type AssigneeErrorKey,
  type AssigneeKind,
} from '@/lib/inbox/assignees';

const KINDS: readonly AssigneeKind[] = ['sale', 'technician', 'doctor'];
const DEBOUNCE_MS = 250;

export type AssigneeDialogMode =
  { type: 'add' } | { type: 'transfer'; from: { userId: string; name: string; kind: string } };

export function AssigneeDialog({
  conversationId,
  mode,
  existingKinds,
  onClose,
  onError,
}: Readonly<{
  conversationId: string;
  mode: AssigneeDialogMode | null;
  existingKinds: readonly string[];
  onClose: () => void;
  onError: (key: AssigneeErrorKey) => void;
}>) {
  const t = useTranslations('inbox.assignee');
  const kindId = useId();
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [kind, setKind] = useState<AssigneeKind>('sale');
  const open = mode !== null;
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  // A fresh start each time the dialog opens.
  useEffect(() => {
    if (!mode) return;
    setText('');
    setQuery('');
    setPicked(null);
    setKind(existingKinds.includes('sale') ? 'technician' : 'sale');
  }, [open]);
  const candidates = useAssigneeCandidates(conversationId, query, open);
  const add = useAddAssignee(conversationId);
  const transfer = useTransferAssignee(conversationId);
  const pending = add.isPending || transfer.isPending;
  const items = candidates.data?.items ?? [];

  const confirm = () => {
    if (!mode || !picked || pending) return;
    const done = {
      onSuccess: onClose,
      onError: (e: unknown) => {
        onClose();
        onError(assigneeErrorKey(e));
      },
    };
    if (mode.type === 'add') add.mutate({ userId: picked, kind }, done);
    else transfer.mutate({ userId: mode.from.userId, toUserId: picked }, done);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={mode?.type === 'transfer' ? t('dialogTitleChange') : t('dialogTitleAdd')}
      footer={
        <Button aria-disabled={pending || !picked} onClick={confirm}>
          {t('confirm')}
        </Button>
      }
    >
      <SearchBox label={t('search')} placeholder={t('search')} value={text} onChange={setText} />
      {mode?.type === 'add' ? (
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={kindId} className="text-xs text-ink-muted">
            {t('kindLabel')}
          </label>
          <select
            id={kindId}
            value={kind}
            onChange={(e) => setKind(e.target.value as AssigneeKind)}
            className="h-11 rounded-control border border-line bg-surface-raised px-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand"
          >
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`kind.${k}`)}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {candidates.data && items.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : (
        <div role="radiogroup" aria-label={t('dialogTitleAdd')} className="flex flex-col">
          {items.map((c) => (
            <label
              key={c.userId}
              className="flex min-h-11 cursor-pointer items-center gap-3 text-sm"
            >
              <input
                type="radio"
                name="assignee-candidate"
                value={c.userId}
                checked={picked === c.userId}
                onChange={() => setPicked(c.userId)}
                className="size-4 accent-brand"
              />
              {c.name}
            </label>
          ))}
        </div>
      )}
    </Dialog>
  );
}
