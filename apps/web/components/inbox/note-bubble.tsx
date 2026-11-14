'use client';
// S3-17e; US-INB-11; brainstorm §3.5; invariant 2 and 7: one internal note in the thread, centred
// on warning-soft. The body is a React text node (never HTML); the names the API lists in
// `mentions` are set bold where "@Tên" appears. "Xóa" shows only while the server says
// `canDelete` (the delete route checks again). A note's text never goes to a log, toast or URL.
import type { InternalNote } from '@spamkt/shared';
import { useState, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The body as text and bold mention names (longest name first, so "An Nhi" wins over "An"). */
function bodyParts(body: string, names: readonly string[]): ReactNode[] {
  const unique = [...new Set(names)].sort((a, b) => b.length - a.length);
  if (unique.length === 0) return [body];
  const pattern = new RegExp(`(@(?:${unique.map(escapeRegExp).join('|')}))`, 'g');
  return body
    .split(pattern)
    .map((part, index) => (index % 2 === 1 ? <strong key={index}>{part}</strong> : part));
}

export function NoteBubble({
  note,
  onDelete,
  deleting,
}: Readonly<{
  note: InternalNote;
  onDelete: (noteId: string) => void;
  deleting: boolean;
}>) {
  const t = useTranslations('inbox.note');
  const format = useFormatter();
  const [confirming, setConfirming] = useState(false);
  const parts =
    note.body === null
      ? []
      : bodyParts(
          note.body,
          note.mentions.map((m) => m.name),
        );
  return (
    <div id={`note-${note.id}`} className="flex justify-center px-4 py-1.5 phone:px-2.5">
      <div className="max-w-[80%] rounded-[14px] bg-warning-soft px-3 py-2 text-warning">
        {note.deleted || note.body === null ? (
          <p className="my-0 text-sm italic text-warning">{t('deleted')}</p>
        ) : (
          <p className="my-0 text-sm whitespace-pre-wrap break-words text-ink">{parts}</p>
        )}
        <p className="my-0 mt-1 text-xs">
          {t('footer', {
            author: note.author.name,
            time: format.dateTime(new Date(note.createdAt), { timeStyle: 'short' }),
          })}
        </p>
        {note.canDelete && !note.deleted ? (
          <Button
            variant="ghost"
            size="sm"
            className="min-h-11 text-warning"
            onClick={() => setConfirming(true)}
          >
            {t('delete')}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirming}
        title={t('deleteConfirm')}
        body={t('deleteConfirmBody')}
        confirmLabel={t('delete')}
        pending={deleting}
        onConfirm={() => {
          onDelete(note.id);
          setConfirming(false);
        }}
        onClose={() => setConfirming(false)}
      />
    </div>
  );
}
