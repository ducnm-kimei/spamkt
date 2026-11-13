'use client';
// S3-18e; US-CUS-04, US-CUS-05; brainstorm §3.7; invariants 2, 5, 7: "Định danh". Zalo identities
// are read-only (never merged or suggested by Zalo id); phones show the API's masked string. With
// the server flag `canEdit` a phone can be added, changed or removed. A taken phone answers with
// one fixed sentence; the pair (if any) then comes from the duplicates route, never from the error.
import { CUSTOMER_ERROR_CODES } from '@spamkt/shared';
import Link from 'next/link';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { MergeDialog, type DuplicatePair } from '@/components/customers/merge-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useCustomerDuplicates, usePhoneIdentity, type PhoneAction } from '@/lib/customers/queries';

type Profile = components['schemas']['CustomerDetailDto'];
type Problem = 'exists' | 'limit' | 'invalid' | 'gone' | 'failed';

function problemOf(error: unknown): Problem {
  if (!(error instanceof ApiError)) return 'failed';
  if (error.code === CUSTOMER_ERROR_CODES.PHONE_EXISTS) return 'exists';
  if (error.code === CUSTOMER_ERROR_CODES.PHONE_LIMIT_REACHED) return 'limit';
  if (error.status === 400) return 'invalid';
  return error.status === 403 || error.status === 404 ? 'gone' : 'failed';
}

function Row({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="text-sm break-words">{children}</dd>
    </div>
  );
}

export function IdentitiesCard({ profile }: Readonly<{ profile: Profile }>) {
  const t = useTranslations('customers');
  const phoneCall = usePhoneIdentity(profile.id, profile.id);
  // `form`: the id of the identity being changed, 'new' for an added one, null for none.
  const [form, setForm] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [merging, setMerging] = useState<DuplicatePair | null>(null);
  const duplicates = useCustomerDuplicates(profile.id, profile.canEdit && problem === 'exists');
  const pair = (duplicates.data?.items ?? []).find((item) =>
    item.customers.some((side) => side.id === profile.id),
  );
  const other = pair?.customers.find((side) => side.id !== profile.id);
  const dash = '—';
  // The generated client labels the union members by DTO name, not by the wire `kind`.
  const zalo = profile.identities.filter(
    (identity): identity is Extract<typeof identity, { channelAccountId: string }> =>
      'channelAccountId' in identity,
  );
  const phones = profile.identities.filter(
    (identity): identity is Extract<typeof identity, { phone: string }> => 'phone' in identity,
  );
  const run = (action: PhoneAction, done: () => void) => {
    setProblem(null);
    phoneCall.mutate(action, {
      onSuccess: () => {
        setValue('');
        done();
      },
      onError: (error) => {
        setProblem(problemOf(error));
        setRemoving(null);
      },
    });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const phone = value.trim();
    if (form === null || phone === '') return;
    run(form === 'new' ? { kind: 'add', phone } : { kind: 'change', identityId: form, phone }, () =>
      setForm(null),
    );
  };
  const open = (next: string | null) => {
    setForm(next);
    setValue('');
    setProblem(null);
  };
  const editor = (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <Input
        aria-label={t('identities.newPhone')}
        inputMode="tel"
        autoComplete="off"
        className="w-auto flex-1"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Button type="submit" aria-disabled={phoneCall.isPending}>
        {t('identities.save')}
      </Button>
      <Button variant="outline" onClick={() => open(null)}>
        {t('identities.cancel')}
      </Button>
    </form>
  );
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle as="h2">{t('overview.identities')}</CardTitle>
        {profile.canEdit && form === null ? (
          <Button variant="outline" size="sm" onClick={() => open('new')}>
            {t('identities.addPhone')}
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <dl className="flex flex-col gap-3">
          {zalo.map((identity) => (
            <Row
              key={identity.id}
              label={t('overview.zaloAccount', {
                name: identity.channelAccountName ?? t('overview.zaloFallback'),
              })}
            >
              {identity.zaloName ?? dash}
            </Row>
          ))}
          {phones.length === 0 ? (
            <Row label={t('overview.phone')}>{profile.phone ?? dash}</Row>
          ) : null}
          {phones.map((identity) => (
            <Row key={identity.id} label={t('overview.phone')}>
              {form === identity.id ? (
                editor
              ) : (
                <span className="flex flex-wrap items-center gap-2">
                  <span>{identity.phone}</span>
                  {profile.canEdit ? (
                    <>
                      <Button variant="ghost" size="sm" onClick={() => open(identity.id)}>
                        {t('identities.change')}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setRemoving(identity.id)}>
                        {t('identities.remove')}
                      </Button>
                    </>
                  ) : null}
                </span>
              )}
            </Row>
          ))}
        </dl>
        {form === 'new' ? editor : null}
        {problem === 'exists' ? (
          <Notice tone="warning" live>
            <p className="font-medium">{t('identities.exists')}</p>
            {other ? (
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href={`/khach-hang/${other.id}`}
                  className="inline-flex min-h-11 items-center font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                >
                  {t('identities.openProfile')}
                </Link>
                {pair ? (
                  <Button variant="outline" size="sm" onClick={() => setMerging(pair)}>
                    {t('identities.merge')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </Notice>
        ) : problem !== null ? (
          <FormError id="identities-error">
            {problem === 'gone' ? t('profile.notFound') : t(`identities.${problem}`)}
          </FormError>
        ) : null}
        <p className="text-xs text-ink-muted">{t('overview.zaloHint')}</p>
      </CardContent>
      <ConfirmDialog
        open={removing !== null}
        title={t('identities.removeTitle')}
        body={t('identities.removeBody')}
        confirmLabel={t('identities.removeConfirm')}
        pending={phoneCall.isPending}
        onConfirm={() => {
          if (removing === null) return;
          run({ kind: 'remove', identityId: removing }, () => setRemoving(null));
        }}
        onClose={() => setRemoving(null)}
      />
      {merging ? (
        <MergeDialog open currentId={profile.id} pair={merging} onClose={() => setMerging(null)} />
      ) : null}
    </Card>
  );
}
