'use client';
// Create a tenant (US-ADM-02): spa, plan and quotas, first branch, owner. One request; the API
// creates everything in one transaction or nothing. The owner's activation link comes back ONCE and
// stays in this component's memory only (not in the query cache, storage, URL, a toast or a log);
// leaving the page loses it, and "cấp lại link" on the tenant page issues a new one.
import { PLATFORM_RESERVED_SLUGS, TENANT_SLUG_PATTERN } from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { LinkReveal } from '@/components/staff/link-reveal';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { PageHeading } from '@/components/ui/page-heading';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { platformErrorKey } from '@/lib/platform/errors';
import { planLabel, usePlanOptions } from '@/lib/platform/use-plans';

const SELECT =
  'h-11 rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';
const LEGEND = 'mb-1 text-lg leading-tight font-semibold text-balance';

export function slugProblem(slug: string): 'slugBad' | 'slugReserved' | null {
  if (!TENANT_SLUG_PATTERN.test(slug)) return 'slugBad';
  return PLATFORM_RESERVED_SLUGS.includes(slug) ? 'slugReserved' : null;
}

const toQuota = (text: string): number | undefined => {
  const n = Number(text);
  return text.trim() !== '' && Number.isInteger(n) && n >= 1 ? n : undefined;
};

export function TenantCreate() {
  const n = useTranslations('platform.tenants.new');
  const p = useTranslations('platform');
  const errors = useTranslations('platform.tenants.errors');
  const session = useAuthSession();
  const client = useQueryClient();
  const { plans, ready } = usePlanOptions();
  const ids = { error: useId(), slug: useId(), slugHint: useId() };
  const [f, setF] = useState({
    name: '',
    slug: '',
    planId: '',
    branchQuota: '',
    userQuota: '',
    branch: '',
    owner: '',
    phone: '',
    email: '',
  });
  const [missing, setMissing] = useState(false);
  const set = (key: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((s) => ({ ...s, [key]: e.target.value }));

  const create = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await session.api().POST('/platform/tenants', {
        body: {
          name: f.name.trim(),
          slug: f.slug.trim(),
          planId: f.planId,
          firstBranchName: f.branch.trim(),
          ...(toQuota(f.branchQuota) ? { branchQuota: toQuota(f.branchQuota) } : {}),
          ...(toQuota(f.userQuota) ? { userQuota: toQuota(f.userQuota) } : {}),
          owner: {
            fullName: f.owner.trim(),
            ...(f.phone.trim() ? { phone: f.phone.trim() } : {}),
            ...(f.email.trim() ? { email: f.email.trim() } : {}),
          },
        },
      });
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: () => void client.invalidateQueries({ queryKey: ['platform'] }),
  });

  const chosen = plans.find((p) => p.id === f.planId);
  const slug = f.slug.trim();
  const slugIssue = slug === '' ? null : slugProblem(slug);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    const complete =
      f.name.trim() &&
      slug &&
      !slugIssue &&
      f.planId &&
      f.branch.trim() &&
      f.owner.trim() &&
      (f.phone.trim() || f.email.trim());
    if (!complete) return setMissing(true);
    setMissing(false);
    create.mutate();
  };

  if (create.data) {
    return (
      <div className="flex max-w-3xl flex-col gap-6">
        <PageHeading eyebrow={p('eyebrow')} title={n('title')} />
        <Card>
          <CardContent className="flex flex-col gap-3">
            <p role="status">{n('created', { name: create.data.tenant.name })}</p>
            <LinkReveal
              link={create.data.ownerActivation.link}
              expiresAt={create.data.ownerActivation.expiresAt}
            />
            <div className="flex flex-wrap gap-2">
              <Link href={`/quan-tri/tenant/${create.data.tenant.id}`} className={buttonVariants()}>
                {n('open')}
              </Link>
              <Button
                variant="secondary"
                onClick={() => {
                  setF({
                    name: '',
                    slug: '',
                    planId: '',
                    branchQuota: '',
                    userQuota: '',
                    branch: '',
                    owner: '',
                    phone: '',
                    email: '',
                  });
                  create.reset();
                }}
              >
                {n('createAnother')}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const field = (label: string, key: keyof typeof f, props: Record<string, unknown> = {}) => (
    <label className="flex flex-col gap-1 text-sm font-medium">
      {label}
      <Input value={f[key]} onChange={set(key)} autoComplete="off" {...props} />
    </label>
  );

  return (
    <form onSubmit={submit} noValidate className="flex max-w-3xl flex-col gap-6">
      <Link
        href="/quan-tri"
        className="inline-flex min-h-11 items-center self-start rounded-control text-sm text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      >
        ← {n('back')}
      </Link>
      <PageHeading eyebrow={p('eyebrow')} title={n('title')} />
      <Card>
        <CardContent>
          <fieldset className="flex flex-col gap-3">
            <legend className={LEGEND}>{n('spa')}</legend>
            {field(n('name'), 'name', { maxLength: 200 })}
            <div className="flex flex-col gap-1">
              <label htmlFor={ids.slug} className="text-sm font-medium">
                {n('slug')}
              </label>
              <Input
                id={ids.slug}
                value={f.slug}
                onChange={set('slug')}
                maxLength={40}
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={slugIssue ? true : undefined}
                aria-describedby={ids.slugHint}
              />
              <p
                id={ids.slugHint}
                className={slugIssue ? 'text-sm font-medium' : 'text-sm text-ink-muted'}
              >
                {slugIssue ? n(slugIssue) : slug ? n('slugOk') : n('slugHint')}
              </p>
            </div>
            <label className="flex flex-col gap-1 text-sm font-medium">
              {n('plan')}
              <select value={f.planId} onChange={set('planId')} className={SELECT}>
                <option value="">{n('pickPlan')}</option>
                {plans.map((plan) => (
                  <option key={plan.id} value={plan.id}>
                    {planLabel(plan)}
                  </option>
                ))}
              </select>
              {ready && plans.length === 0 ? (
                <span className="text-sm font-normal text-ink-muted">{n('noPlans')}</span>
              ) : null}
            </label>
            <div className="grid grid-cols-2 gap-3">
              {field(n('branchQuota'), 'branchQuota', {
                inputMode: 'numeric',
                placeholder: chosen ? String(chosen.branchQuota) : undefined,
              })}
              {field(n('userQuota'), 'userQuota', {
                inputMode: 'numeric',
                placeholder: chosen ? String(chosen.userQuota) : undefined,
              })}
            </div>
            <p className="-mt-2 text-sm text-ink-muted">{n('quotaHint')}</p>
          </fieldset>
        </CardContent>
      </Card>
      <Card>
        <CardContent>
          <fieldset className="flex flex-col gap-3">
            <legend className={LEGEND}>{n('firstBranch')}</legend>
            {field(n('branchName'), 'branch', { maxLength: 120 })}
          </fieldset>
        </CardContent>
      </Card>
      <Card>
        <CardContent>
          <fieldset className="flex flex-col gap-3">
            <legend className={LEGEND}>{n('owner')}</legend>
            {field(n('ownerName'), 'owner', { maxLength: 120 })}
            {field(n('ownerPhone'), 'phone', { inputMode: 'tel' })}
            {field(n('ownerEmail'), 'email', { type: 'email' })}
            <p className="-mt-2 text-sm text-ink-muted">{n('ownerHint')}</p>
          </fieldset>
        </CardContent>
      </Card>
      {missing ? (
        <FormError id={ids.error}>{n('required')}</FormError>
      ) : create.isError ? (
        <FormError id={ids.error}>{errors(platformErrorKey(create.error))}</FormError>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Link href="/quan-tri" className={buttonVariants({ variant: 'secondary' })}>
          {n('cancel')}
        </Link>
        <Button type="submit" aria-disabled={create.isPending}>
          {create.isPending ? n('submitting') : n('submit')}
        </Button>
      </div>
    </form>
  );
}
