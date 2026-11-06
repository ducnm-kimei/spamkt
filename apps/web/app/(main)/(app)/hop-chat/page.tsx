import { translator as t } from '@/lib/i18n.server';

// The right-hand side before a conversation is picked (seen from `md` up; the layout hides it on
// phones, where the list fills the screen).
export default function InboxPage() {
  return <p className="m-auto p-6 text-center text-ink-muted">{t('inbox.pick')}</p>;
}
