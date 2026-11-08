'use client';

import { MessageCircle } from 'lucide-react';
import { useTranslations } from 'use-intl';

export function InboxWelcome() {
  const t = useTranslations('inbox');
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-surface p-6 text-center text-brand">
      <MessageCircle aria-hidden="true" size={54} strokeWidth={1} />
      <h2 className="font-display text-2xl font-normal text-ink">{t('welcome.title')}</h2>
      <p className="text-sm text-ink-muted">{t('pick')}</p>
    </div>
  );
}
