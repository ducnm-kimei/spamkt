'use client';
// S6-14a: the note above the composer of a customer who refuses campaign messages.
import { useTranslations } from 'use-intl';

export function OptOutLine() {
  const t = useTranslations('inbox');
  return (
    <div role="note" className="flex justify-center px-4 py-1.5">
      <p className="max-w-[80%] rounded-[14px] bg-warning-soft px-3 py-2 text-center text-xs text-warning">
        {t('optOut.line')}
      </p>
    </div>
  );
}
