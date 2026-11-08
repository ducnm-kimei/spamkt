'use client';
// One tenant (US-ADM-04..06): plan and quotas, domains, suspend / reactivate, re-issue the owner's
// activation link. Counters and subscription data only: no customers, messages or staff.
// - Lowering a quota below current use is saved with a warning (owner decision), never refused.
// - Suspend and removing a domain are confirmed in a dialog. The suspend reason is sent because the
//   API requires it; it is shown here as a hint only.
// - The owner's link is shown ONCE, held in this component's memory (no cache, storage, toast, log).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { NotFoundPage } from '@/components/app/status-page';
import { FormError } from '@/components/auth/auth-card';
import { LinkReveal } from '@/components/staff/link-reveal';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { platformErrorKey } from '@/lib/platform/errors';
import { planLabel, usePlanOptions } from '@/lib/platform/use-plans';

type Detail = components['schemas']['PlatformTenantDetailDto'];
type Domain = components['schemas']['PlatformDomainDto'];
type Reason = components['schemas']['PlatformTenantSuspendRequestDto']['reason'];
const REASONS: readonly Reason[] = [
  'non_payment',
  'policy_violation',
  'security',
  'owner_request',
  'other',
];
const SELECT =
  'h-11 rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

export const tenantKey = (id: string) => ['platform', 'tenant', id] as const;

function Section({
  title,
  action,
  children,
}: Readonly<{ title: string; action?: ReactNode; children: ReactNode }>) {
  return (
    <Card role="region" aria-label={title}>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle as="h2">{title}</CardTitle>
        {action}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{children}</CardContent>
    </Card>
  );
}

export function TenantDetail({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('platform.tenants.detail');
  const session = useAuthSession();
  const tenant = useQuery({
    queryKey: tenantKey(id),
    queryFn: () =>
      unwrap(session.api().GET('/platform/tenants/{id}', { params: { path: { id } } })),
  });
  if (tenant.error instanceof ApiError && tenant.error.status === 404) return <NotFoundPage />;
  if (tenant.isError) {
    return (
      <div className="flex flex-col items-start gap-2">
        <Notice tone="danger" live>
          {t('loadError')}
        </Notice>
        <Button variant="secondary" onClick={() => void tenant.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  }
  if (!tenant.data) return null;
  return <Loaded tenant={tenant.data} />;
}

function Loaded({ tenant }: Readonly<{ tenant: Detail }>) {
  const t = useTranslations('platform.tenants');
  const d = useTranslations('platform.tenants.detail');
  const errors = useTranslations('platform.tenants.errors');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const [suspending, setSuspending] = useState(false);
  const [reason, setReason] = useState<Reason>('non_payment');
  const [editingPlan, setEditingPlan] = useState(false);
  const [addingDomain, setAddingDomain] = useState(false);
  const [removing, setRemoving] = useState<Domain | null>(null);
  const [link, setLink] = useState<{ link: string; expiresAt: string } | null>(null);
  const [planWarnings, setPlanWarnings] = useState<readonly string[]>([]);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: tenantKey(tenant.id) });
    void client.invalidateQueries({ queryKey: ['platform', 'tenants'] });
  };
  const api = () => session.api();
  const path = { params: { path: { id: tenant.id } } } as const;

  const lifecycle = useMutation({
    mutationFn: async (action: 'suspend' | 'reactivate') => {
      const { data, error, response } =
        action === 'suspend'
          ? await api().POST('/platform/tenants/{id}/suspend', { ...path, body: { reason } })
          : await api().POST('/platform/tenants/{id}/reactivate', path);
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return { data, action };
    },
    onSuccess: ({ data, action }) => {
      client.setQueryData(tenantKey(tenant.id), data);
      setSuspending(false);
      toast({ title: action === 'suspend' ? d('suspended') : d('reactivated') });
      void client.invalidateQueries({ queryKey: ['platform', 'tenants'] });
    },
    onError: (e, action) => {
      if (action === 'reactivate') toast({ title: errors(platformErrorKey(e)), kind: 'error' });
    },
  });

  const reissue = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await api().POST(
        '/platform/tenants/{id}/owner-activation-link',
        path,
      );
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: setLink,
    onError: (e) => toast({ title: errors(platformErrorKey(e)), kind: 'error' }),
  });

  const removeDomain = useMutation({
    mutationFn: async (domain: Domain) => {
      const { error, response } = await api().POST('/platform/tenants/{id}/domains/remove', {
        ...path,
        body: { hostname: domain.hostname },
      });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      setRemoving(null);
      toast({ title: d('domains.removed') });
      refresh();
    },
  });

  const sub = tenant.subscription;
  const warnings = [...new Set([...tenant.warnings, ...planWarnings])];
  const suspended = tenant.status === 'suspended';

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Link
        href="/quan-tri"
        className="inline-flex min-h-11 items-center self-start rounded-control text-sm text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      >
        ← {d('back')}
      </Link>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex flex-wrap items-center gap-3 text-3xl font-semibold text-balance text-ink phone:text-2xl">
          {tenant.name}
          <Badge tone={suspended ? 'neutral' : 'success'}>{t(`status.${tenant.status}`)}</Badge>
        </h1>
        {suspended ? (
          <Button
            variant="secondary"
            aria-disabled={lifecycle.isPending}
            onClick={() => lifecycle.mutate('reactivate')}
          >
            {d('reactivate')}
          </Button>
        ) : (
          <Button variant="secondary" onClick={() => setSuspending(true)}>
            {d('suspend')}
          </Button>
        )}
      </header>

      <Section
        title={d('plan.title')}
        action={
          <Button variant="ghost" size="sm" onClick={() => setEditingPlan(true)}>
            {d('plan.edit')}
          </Button>
        }
      >
        <p className="text-sm">
          {sub
            ? d('plan.summary', {
                plan: sub.planCode,
                branches: sub.usedBranches,
                branchQuota: sub.branchQuota,
                users: sub.usedUsers,
                userQuota: sub.userQuota,
              })
            : d('plan.none')}
        </p>
        {warnings.includes('BRANCH_QUOTA_BELOW_USAGE') ? (
          <Notice tone="warning" live>
            {d('plan.warnBranches')}
          </Notice>
        ) : null}
        {warnings.includes('USER_QUOTA_BELOW_USAGE') ? (
          <Notice tone="warning" live>
            {d('plan.warnUsers')}
          </Notice>
        ) : null}
      </Section>

      <Section
        title={d('domains.title')}
        action={
          <Button variant="ghost" size="sm" onClick={() => setAddingDomain(true)}>
            {d('domains.add')}
          </Button>
        }
      >
        {tenant.domains.length === 0 ? (
          <p className="text-sm text-ink-muted">{d('domains.empty')}</p>
        ) : null}
        <ul className="flex flex-col divide-y divide-line">
          {tenant.domains.map((domain) => (
            <li
              key={domain.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
            >
              <span>
                {domain.hostname}
                {domain.isDefault ? (
                  <span className="ml-2 text-ink-muted">({d('domains.default')})</span>
                ) : null}
              </span>
              {domain.isDefault ? null : (
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={d('domains.removeLabel', { host: domain.hostname })}
                  onClick={() => setRemoving(domain)}
                >
                  {d('domains.remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p className="text-sm text-ink-muted">{d('domains.tls')}</p>
      </Section>

      <Section title={d('owner.title')}>
        <p className="text-sm text-ink-muted">{d('owner.hint')}</p>
        <Button
          variant="secondary"
          className="self-start"
          aria-disabled={reissue.isPending}
          onClick={() => reissue.mutate()}
        >
          {d('owner.reissue')}
        </Button>
      </Section>

      <Dialog
        open={suspending}
        onOpenChange={(o) => !o && (setSuspending(false), lifecycle.reset())}
        title={d('suspendTitle')}
        description={d('suspendBody', { name: tenant.name })}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" onClick={() => (setSuspending(false), lifecycle.reset())}>
              {d('plan.cancel')}
            </Button>
            <Button aria-disabled={lifecycle.isPending} onClick={() => lifecycle.mutate('suspend')}>
              {d('suspendConfirm')}
            </Button>
          </>
        }
      >
        <label className="flex flex-col gap-1 text-sm font-medium">
          {d('reason')}
          <select
            value={reason}
            onChange={(e) => setReason(e.target.value as Reason)}
            className={SELECT}
          >
            {REASONS.map((r) => (
              <option key={r} value={r}>
                {d(`reasons.${r}`)}
              </option>
            ))}
          </select>
        </label>
        {lifecycle.isError ? (
          <FormError id="suspend-error">{errors(platformErrorKey(lifecycle.error))}</FormError>
        ) : null}
      </Dialog>

      <PlanDialog
        key={`plan-${editingPlan}-${sub?.planId}-${sub?.branchQuota}-${sub?.userQuota}`}
        tenant={tenant}
        open={editingPlan}
        onClose={() => setEditingPlan(false)}
        onSaved={(w) => {
          setPlanWarnings(w);
          refresh();
        }}
      />
      <DomainDialog
        key={`domain-${addingDomain}`}
        tenantId={tenant.id}
        open={addingDomain}
        onClose={() => setAddingDomain(false)}
        onSaved={refresh}
      />
      <ConfirmDialog
        open={removing !== null}
        title={d('domains.removeTitle')}
        body={d('domains.removeBody', { host: removing?.hostname ?? '' })}
        confirmLabel={d('domains.removeConfirm')}
        pending={removeDomain.isPending}
        error={removeDomain.isError ? errors(platformErrorKey(removeDomain.error)) : null}
        onConfirm={() => removing && removeDomain.mutate(removing)}
        onClose={() => {
          setRemoving(null);
          removeDomain.reset();
        }}
      />
      <Dialog
        open={link !== null}
        onOpenChange={(o) => !o && setLink(null)}
        title={d('owner.linkTitle')}
        description={d('owner.linkBody', { name: tenant.name })}
        dismissOnBackdrop={false}
      >
        {link ? <LinkReveal link={link.link} expiresAt={link.expiresAt} /> : null}
      </Dialog>
    </div>
  );
}

function PlanDialog({
  tenant,
  open,
  onClose,
  onSaved,
}: Readonly<{
  tenant: Detail;
  open: boolean;
  onClose: () => void;
  onSaved: (warnings: readonly string[]) => void;
}>) {
  const d = useTranslations('platform.tenants.detail.plan');
  const errors = useTranslations('platform.tenants.errors');
  const session = useAuthSession();
  const { toast } = useToast();
  const { plans } = usePlanOptions();
  const sub = tenant.subscription;
  const [planId, setPlanId] = useState(sub?.planId ?? '');
  const [branchQuota, setBranchQuota] = useState(String(sub?.branchQuota ?? ''));
  const [userQuota, setUserQuota] = useState(String(sub?.userQuota ?? ''));
  const [problem, setProblem] = useState<'nothing' | 'invalidQuota' | null>(null);

  const save = useMutation({
    mutationFn: async (body: components['schemas']['PlatformSubscriptionChangeRequestDto']) => {
      const { data, error, response } = await session
        .api()
        .PATCH('/platform/tenants/{id}/subscription', {
          params: { path: { id: tenant.id } },
          body,
        });
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: (data) => {
      toast({ title: d('saved') });
      onSaved(data.warnings);
      onClose();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    const body: components['schemas']['PlatformSubscriptionChangeRequestDto'] = {};
    const b = Number(branchQuota),
      u = Number(userQuota);
    if (!Number.isInteger(b) || b < 1 || !Number.isInteger(u) || u < 1)
      return setProblem('invalidQuota');
    if (planId && planId !== sub?.planId) body.planId = planId;
    if (b !== sub?.branchQuota) body.branchQuota = b;
    if (u !== sub?.userQuota) body.userQuota = u;
    if (Object.keys(body).length === 0) return setProblem('nothing');
    setProblem(null);
    save.mutate(body);
  };

  // The current plan is always an option even when no other tenant lists it.
  const options = new Map(plans.map((p) => [p.id, planLabel(p)]));
  if (sub && !options.has(sub.planId)) options.set(sub.planId, sub.planCode);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={d('editTitle')}
      dismissOnBackdrop={false}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium">
          {d('planLabel')}
          <select value={planId} onChange={(e) => setPlanId(e.target.value)} className={SELECT}>
            {[...options].map(([id, code]) => (
              <option key={id} value={id}>
                {code}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          {d('branchQuota')}
          <Input
            value={branchQuota}
            inputMode="numeric"
            onChange={(e) => setBranchQuota(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          {d('userQuota')}
          <Input
            value={userQuota}
            inputMode="numeric"
            onChange={(e) => setUserQuota(e.target.value)}
          />
        </label>
        {problem ? (
          <FormError id="plan-problem">{d(problem)}</FormError>
        ) : save.isError ? (
          <FormError id="plan-error">{errors(platformErrorKey(save.error))}</FormError>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {d('cancel')}
          </Button>
          <Button type="submit" aria-disabled={save.isPending}>
            {save.isPending ? d('saving') : d('save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function DomainDialog({
  tenantId,
  open,
  onClose,
  onSaved,
}: Readonly<{ tenantId: string; open: boolean; onClose: () => void; onSaved: () => void }>) {
  const d = useTranslations('platform.tenants.detail.domains');
  const errors = useTranslations('platform.tenants.errors');
  const session = useAuthSession();
  const { toast } = useToast();
  const [hostname, setHostname] = useState('');

  const add = useMutation({
    mutationFn: async () => {
      const { error, response } = await session.api().POST('/platform/tenants/{id}/domains', {
        params: { path: { id: tenantId } },
        body: { hostname: hostname.trim().toLowerCase() },
      });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      toast({ title: d('added') });
      onSaved();
      onClose();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!add.isPending && hostname.trim()) add.mutate();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={d('addTitle')}
      dismissOnBackdrop={false}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium">
          {d('hostname')}
          <Input
            value={hostname}
            onChange={(e) => setHostname(e.target.value)}
            autoCapitalize="none"
            spellCheck={false}
          />
          <span className="text-sm font-normal text-ink-muted">{d('hostHint')}</span>
        </label>
        {add.isError ? (
          <FormError id="domain-error">{errors(platformErrorKey(add.error))}</FormError>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {d('cancel')}
          </Button>
          <Button type="submit" aria-disabled={add.isPending}>
            {add.isPending ? d('adding') : d('addSubmit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
