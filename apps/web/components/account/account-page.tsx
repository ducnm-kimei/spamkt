'use client';
// "Tài khoản của tôi": profile, password change and signed-in devices of the current user. Every
// call is the user's own (/me, /me/password, /me/sessions): there is no id to guess. The phone is
// the masked form the API sends; nothing here asks for the full number.
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { PageHeading } from '@/components/ui/page-heading';
import { useMe, type Me } from '@/lib/auth/use-me';
import { PasswordForm } from './password-form';
import { SessionsPanel } from './sessions-panel';

export function Section({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  return (
    <Card role="region" aria-label={title}>
      <CardHeader>
        <CardTitle as="h2">{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{children}</CardContent>
    </Card>
  );
}

export function AccountPage() {
  const t = useTranslations('account');
  const me = useMe();
  return (
    <main className="flex flex-col gap-6">
      <PageHeading title={t('title')} description={t('description')} />
      <div className="grid items-start gap-4 min-[1101px]:grid-cols-2">
        {me.data ? <Profile me={me.data} /> : null}
        <PasswordForm />
      </div>
      <SessionsPanel />
    </main>
  );
}

function Profile({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('account.profile');
  const none = t('none');
  return (
    <Section title={t('title')}>
      <div className="flex items-center gap-3">
        <Avatar decorative name={me.user.fullName} />
        <span className="font-semibold">{me.user.fullName}</span>
      </div>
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
