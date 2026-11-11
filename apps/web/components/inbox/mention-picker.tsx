'use client';
// S3-17f; US-INB-12; brainstorm §3.6; invariant 2: the @ suggestions of the note composer. Only what
// GET /conversations/{id}/mentionable returned; the composer owns the highlighted index and the
// focus (the textarea is the combobox), so this is a plain listbox. On phones (<= 760 px) it is a
// block above the box, not a sheet of its own.
import { useTranslations } from 'use-intl';
import { cn } from '@/lib/utils';

export interface MentionCandidate {
  userId: string;
  name: string;
}

export const mentionOptionId = (listId: string, index: number) => `${listId}-option-${index}`;

export function MentionPicker({
  id,
  status,
  items,
  activeIndex,
  onPick,
}: Readonly<{
  id: string;
  status: 'loading' | 'error' | 'ready';
  items: readonly MentionCandidate[];
  activeIndex: number;
  onPick: (person: MentionCandidate) => void;
}>) {
  const t = useTranslations('inbox.composer');
  const message =
    status === 'loading'
      ? t('mentionSearching')
      : status === 'error'
        ? t('mentionError')
        : items.length === 0
          ? t('mentionEmpty')
          : null;
  return (
    <div className="absolute inset-x-4 bottom-full z-10 mb-1 max-h-56 overflow-y-auto rounded-card border border-line bg-surface-raised p-1 shadow-card max-[760px]:static max-[760px]:mb-1 max-[760px]:shadow-none phone:inset-x-3">
      {message ? (
        <p role="status" className="px-3 py-2 text-sm text-ink-muted">
          {message}
        </p>
      ) : (
        <ul id={id} role="listbox" aria-label={t('mentionList')}>
          {items.map((person, index) => (
            <li
              key={person.userId}
              id={mentionOptionId(id, index)}
              role="option"
              aria-selected={index === activeIndex}
              // mousedown, not click: the textarea must keep focus and the caret.
              onMouseDown={(event) => {
                event.preventDefault();
                onPick(person);
              }}
              className={cn(
                'flex min-h-11 cursor-pointer items-center rounded-control px-3 text-sm text-ink',
                index === activeIndex && 'bg-brand-soft text-brand',
              )}
            >
              {person.name}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
