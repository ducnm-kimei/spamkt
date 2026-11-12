'use client';
// S3-17h; US-INB-10; brainstorm §3.8; invariants 2, 3: who looks after this customer. The chips
// (header) and the "Người phụ trách" section (panel and sheet). Add / change / remove show only
// when the server says `canAssign`; the write routes check again. Names and kinds only.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import {
  assigneeErrorKey,
  useAssignees,
  useRemoveAssignee,
  type AssigneeErrorKey,
  type AssigneeKind,
} from '@/lib/inbox/assignees';
import { AssigneeDialog, type AssigneeDialogMode } from './assignee-dialog';

const KIND_ORDER: readonly AssigneeKind[] = ['sale', 'technician', 'doctor'];
interface Item {
  userId: string;
  name: string;
  kind: string;
}
const rank = (kind: string) => KIND_ORDER.indexOf(kind as AssigneeKind);
const sorted = (items: readonly Item[]) => [...items].sort((a, b) => rank(a.kind) - rank(b.kind));

/** One line: "Lan (Sale) · Hoa (KTV)"; empty: "Chưa có người phụ trách". */
export function AssigneeChips({ items }: Readonly<{ items: readonly Item[] }>) {
  const t = useTranslations('inbox.assignee');
  const label =
    items.length === 0
      ? t('none')
      : sorted(items)
          .map((a) => `${a.name} (${t(`kind.${a.kind as AssigneeKind}`)})`)
          .join(' · ');
  return <p className="truncate text-xs text-ink-muted">{label}</p>;
}

export function AssigneeSection({ conversationId }: Readonly<{ conversationId: string }>) {
  const t = useTranslations('inbox.assignee');
  const list = useAssignees(conversationId, true);
  const remove = useRemoveAssignee(conversationId);
  const [dialog, setDialog] = useState<AssigneeDialogMode | null>(null);
  const [removing, setRemoving] = useState<Item | null>(null);
  const [error, setError] = useState<AssigneeErrorKey | null>(null);
  const canAssign = list.data?.canAssign ?? false;
  const items = sorted(list.data?.items ?? []);
  const existing = items.map((a) => a.kind);

  const confirmRemove = () => {
    if (!removing) return;
    remove.mutate(removing.userId, {
      onSuccess: () => {
        setRemoving(null);
        setError(null);
      },
      onError: (e) => {
        setRemoving(null);
        setError(assigneeErrorKey(e));
      },
    });
  };

  return (
    <section
      aria-label={t('title')}
      className="flex flex-col gap-2 border-t border-line px-4 py-3 text-left text-sm"
    >
      <h4 className="text-xs font-semibold text-ink-muted">{t('title')}</h4>
      {list.data && items.length === 0 ? <p>{t('none')}</p> : null}
      <ul className="flex flex-col gap-1">
        {items.map((a) => (
          <li key={a.userId} className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate">
              {a.name}{' '}
              <span className="text-ink-muted">· {t(`kind.${a.kind as AssigneeKind}`)}</span>
            </span>
            {canAssign ? (
              <span className="flex shrink-0 gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t('changeFor', { name: a.name })}
                  onClick={() => setDialog({ type: 'transfer', from: a })}
                >
                  {t('change')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t('removeFor', { name: a.name })}
                  onClick={() => setRemoving(a)}
                >
                  {t('remove')}
                </Button>
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {list.data && canAssign ? (
        <Button variant="outline" size="sm" onClick={() => setDialog({ type: 'add' })}>
          {t('add')}
        </Button>
      ) : null}
      {list.data && !canAssign ? <p className="text-xs text-ink-muted">{t('forbidden')}</p> : null}
      {error ? (
        <div className="flex flex-col items-start gap-2">
          <Notice tone="danger" live>
            {t(`errors.${error}`)}
          </Notice>
          {error === 'changed' ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setError(null);
                void list.refetch();
              }}
            >
              {t('reload')}
            </Button>
          ) : null}
        </div>
      ) : null}
      <AssigneeDialog
        conversationId={conversationId}
        mode={dialog}
        existingKinds={existing}
        onClose={() => setDialog(null)}
        onError={setError}
      />
      <ConfirmDialog
        open={removing !== null}
        title={t('remove')}
        body={t('removeConfirm', { name: removing?.name ?? '' })}
        confirmLabel={t('remove')}
        pending={remove.isPending}
        onConfirm={confirmRemove}
        onClose={() => setRemoving(null)}
      />
    </section>
  );
}
