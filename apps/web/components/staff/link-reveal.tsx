'use client';
// A one-time credential link (activation or password reset). It lives in this component's props
// only: not in the query cache, storage or the URL, and it is gone when the dialog closes. Never
// log or toast the link itself; the copy button writes it to the clipboard and says only "copied".
import { useId } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';

export function LinkReveal({ link, expiresAt }: Readonly<{ link: string; expiresAt: string }>) {
  const t = useTranslations('staff.link');
  const format = useFormatter();
  const { toast } = useToast();
  const id = useId();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      toast({ title: t('copied') });
    } catch {
      toast({ title: t('copyFailed'), kind: 'error' });
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        {t('label')}
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          readOnly
          value={link}
          onFocus={(e) => e.currentTarget.select()}
          className="h-10 min-w-0 flex-1 rounded-md border border-line bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        />
        <Button variant="outline" onClick={() => void copy()}>
          {t('copy')}
        </Button>
      </div>
      <p className="text-sm text-ink-muted">
        {t('expires', {
          time: format.dateTime(new Date(expiresAt), { dateStyle: 'short', timeStyle: 'short' }),
        })}
      </p>
    </div>
  );
}
