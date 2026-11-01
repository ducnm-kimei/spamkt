'use client';
// "Tài khoản của tôi": profile, password change and signed-in devices of the current user. Every
// call is the user's own (/me, /me/password, /me/sessions): there is no id to guess. The phone is
// the masked form the API sends; nothing here asks for the full number.
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { useMe, type Me } from '@/lib/auth/use-me';
import { PasswordForm } from './password-form';
import { SessionsPanel } from './sessions-panel';

export function Section({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  return (
    <section
      aria-label={title}
      className="flex flex-col gap-3 rounded-lg border border-line bg-surface-raised p-5"
    >
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function AccountPage() {
  const t = useTranslations('account');
  const me = useMe();
  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-4 px-4 py-6">
      <h1 className="text-2xl font-bold text-balance">{t('title')}</h1>
      {me.data ? <Profile me={me.data} /> : null}
      <PasswordForm />
      <SessionsPanel />
    </main>
  );
}

function Profile({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('account.profile');
  const none = t('none');
  return (
    <Section title={t('title')}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-ink-muted">{t('name')}</dt>
        <dd>{me.user.fullName}</dd>
        <dt className="text-ink-muted">{t('email')}</dt>
        <dd>{me.user.email ?? none}</dd>
        <dt className="text-ink-muted">{t('phone')}</dt>
        <dd>{me.user.phoneMasked ?? none}</dd>
        <dt className="text-ink-muted">{t('roles')}</dt>
        <dd>
          <ul>
            {me.memberships.map((m) => (
              <li key={`${m.branch?.id ?? 'all'}:${m.role.id}`}>
                {m.branch?.name ?? t('allBranches')}: {m.role.name}
              </li>
            ))}
          </ul>
        </dd>
      </dl>
    </Section>
  );
}
