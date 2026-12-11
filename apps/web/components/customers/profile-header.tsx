'use client';
// S3-18c; US-CUS-02, US-CUS-04; brainstorm §3.5; invariants 2, 7: the profile header. The phone is
// the API's masked string; the full number comes only from the audited reveal route, is kept in
// this component's state and is dropped by "Ẩn số" or when the page goes away. Never in a log,
// toast, URL, storage or query cache (the call is made in the handler, not through a query).
import type { components } from '@/lib/api/schema';
import { UserRound } from 'lucide-react';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { toneOf } from '@/components/inbox/customer-tags-editor';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { conversationAvatarOf } from '@/lib/inbox/model';
import { OptOutMenu } from './opt-out-menu';

type Profile = components['schemas']['CustomerDetailDto'];

export function ProfileHeader({ profile }: Readonly<{ profile: Profile }>) {
  const t = useTranslations('customers');
  const session = useAuthSession();
  const { toast } = useToast();
  const [revealed, setPhones] = useState<string[] | null>(null);
  const showButton = profile.canRevealPhone && profile.phone !== null;
  // A reload that withdraws the right (or the phone) hides a number already shown.
  const phones = showButton ? revealed : null;
  const [busy, setBusy] = useState(false);
  const name = profile.fullName ?? profile.displayName ?? t('unnamed');
  const avatar = conversationAvatarOf({ name, threadType: 'user' });
  const reveal = async () => {
    setBusy(true);
    try {
      const result = await unwrap(
        session.api().POST('/customers/{id}/phone/reveal', {
          params: { path: { id: profile.id } },
          body: {},
        }),
      );
      setPhones(result.phones.map((phone) => phone.value));
    } catch {
      toast({ title: t('phone.revealError'), kind: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <header className="flex flex-wrap items-center gap-4">
      <Avatar
        decorative
        size="lg"
        name={name}
        icon={avatar.kind === 'initials' ? undefined : UserRound}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h1 className="text-2xl font-bold break-words text-ink">{name}</h1>
        {profile.tags.length > 0 || profile.optedOut ? (
          <div className="flex flex-wrap gap-1">
            {profile.optedOut ? <Badge tone="warning">{t('optOut.label')}</Badge> : null}
            {profile.tags.map((tag) => (
              <Badge key={tag.id} tone={toneOf(tag.color)}>
                {tag.name}
              </Badge>
            ))}
          </div>
        ) : null}
        <p className="text-sm text-ink-muted">
          <span>{phones === null ? (profile.phone ?? t('list.noPhone')) : phones.join(', ')}</span>
          {' · '}
          {profile.primaryBranch?.name ? (
            <>
              {t('profile.primaryBranch', { name: profile.primaryBranch?.name })}
              {' · '}
            </>
          ) : null}
          {t('profile.source', { name: t(`source.${profile.source}`) })}
        </p>
        {profile.optedOut && profile.optOutSource ? (
          <p className="text-xs text-ink-muted">{t(`optOut.hint.${profile.optOutSource}`)}</p>
        ) : null}
      </div>
      {showButton ? (
        phones === null ? (
          <Button variant="outline" aria-disabled={busy} onClick={() => void reveal()}>
            {t('phone.reveal')}
          </Button>
        ) : (
          <Button variant="outline" onClick={() => setPhones(null)}>
            {t('phone.hide')}
          </Button>
        )
      ) : null}
      <OptOutMenu profile={profile} />
    </header>
  );
}
