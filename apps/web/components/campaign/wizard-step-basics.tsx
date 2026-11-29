'use client';
// Wizard step 1: kind and trigger rollout, name, branch and the sending Zalo account.
// S6-13f: once saved, branch and account are read-only (the API cannot change them).
import Link from 'next/link';
import { useId, type Dispatch } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, type Me } from '@/lib/auth/use-me';
import { kindSelectable } from '@/lib/campaign/continuous';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { accountOptions } from '@/lib/campaign/preview';
import {
  campaignBranches,
  type WizardAction,
  type WizardDraft,
  type WizardError,
} from '@/lib/campaign/wizard';
import { useChannelHealth } from '@/lib/channel/queries';
import { SEGMENT_SELECT } from './segment-filter-fields';
import { WizardStepTrigger } from './wizard-step-trigger';

const KINDS = ['broadcast', 'event', 'drip', 'reactivation'] as const;

interface StepProps {
  me: Me;
  draft: WizardDraft;
  dispatch: Dispatch<WizardAction>;
  errors: readonly WizardError[];
}

export function FieldError({ id, show, text }: { id: string; show: boolean; text: string }) {
  return show ? (
    <p id={id} role="alert" className="text-sm text-danger">
      {text}
    </p>
  ) : null;
}

export function WizardStepBasics({
  me,
  draft,
  dispatch,
  errors,
  locked = false,
}: Readonly<StepProps & { locked?: boolean }>) {
  const t = useTranslations('campaign');
  const id = useId();
  const nameError = errors.includes('name');
  const branchError = errors.includes('branch');
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-name`} className="text-sm font-medium text-ink">
          {t('wizard.name')}
        </label>
        <Input
          id={`${id}-name`}
          value={draft.name}
          aria-invalid={nameError || undefined}
          aria-describedby={nameError ? `${id}-name-error` : undefined}
          onChange={(e) => dispatch({ type: 'set', patch: { name: e.target.value } })}
        />
        <FieldError id={`${id}-name-error`} show={nameError} text={t('wizard.errors.name')} />
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium text-ink">{t('kinds.label')}</legend>
        {KINDS.map((kind) => {
          const soon = !kindSelectable(kind);
          return (
            <div key={kind} className="flex items-start gap-2">
              <input
                id={`${id}-kind-${kind}`}
                type="radio"
                name="kind"
                value={kind}
                checked={kind === (draft.continuous?.kind ?? 'broadcast')}
                onChange={() => dispatch({ type: 'kind', kind })}
                disabled={soon || locked}
                aria-describedby={`${id}-kind-${kind}-hint`}
                className="mt-1 size-4 accent-brand"
              />
              <div className={soon ? 'text-ink-muted' : 'text-ink'}>
                <label htmlFor={`${id}-kind-${kind}`} className="text-sm font-medium">
                  {soon ? `${t(`kinds.${kind}`)} · ${t('kinds.soon')}` : t(`kinds.${kind}`)}
                </label>
                <p id={`${id}-kind-${kind}-hint`} className="text-sm text-ink-muted">
                  {t(`wizard.kindHint.${kind}`)}
                </p>
              </div>
            </div>
          );
        })}
      </fieldset>
      {draft.continuous ? (
        <WizardStepTrigger me={me} draft={draft} dispatch={dispatch} errors={errors} />
      ) : null}
      {locked ? (
        <LockedPlace me={me} draft={draft} />
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-branch`} className="text-sm font-medium text-ink">
              {t('wizard.branch')}
            </label>
            <select
              id={`${id}-branch`}
              className={SEGMENT_SELECT}
              value={draft.branchId}
              aria-invalid={branchError || undefined}
              aria-describedby={branchError ? `${id}-branch-error` : undefined}
              onChange={(e) => dispatch({ type: 'branch', branchId: e.target.value })}
            >
              {campaignBranches(me).map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </select>
            <FieldError
              id={`${id}-branch-error`}
              show={branchError}
              text={t('wizard.errors.branch')}
            />
          </div>
          {can(me, 'channel.view') ? (
            <AccountField draft={draft} dispatch={dispatch} invalid={errors.includes('account')} />
          ) : (
            <Notice>{t('wizard.noChannelView')}</Notice>
          )}
          {!can(me, 'channel.view') && errors.includes('account') ? (
            <FieldError id={`${id}-account-error`} show text={t('wizard.errors.account')} />
          ) : null}
        </>
      )}
    </div>
  );
}

function LockedPlace({ me, draft }: Readonly<Pick<StepProps, 'me' | 'draft'>>) {
  const t = useTranslations('campaign.wizard');
  const branch = me.branches.find((b) => b.id === draft.branchId);
  return (
    <div className="flex flex-col gap-2">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="font-medium text-ink">{t('branch')}</dt>
        <dd className="text-ink">{branch?.name ?? '—'}</dd>
        <dt className="font-medium text-ink">{t('account')}</dt>
        <dd className="text-ink">
          {can(me, 'channel.view') ? <AccountLabel draft={draft} /> : '—'}
        </dd>
      </dl>
      <p className="text-sm text-ink-muted">{t('locked')}</p>
    </div>
  );
}

function AccountLabel({ draft }: Readonly<Pick<StepProps, 'draft'>>) {
  const health = useChannelHealth();
  const account = accountOptions(health.data?.items ?? [], draft.branchId).find(
    (o) => o.id === draft.channelAccountId,
  );
  return account?.label ?? '—';
}

function AccountField({
  draft,
  dispatch,
  invalid,
}: Readonly<Pick<StepProps, 'draft' | 'dispatch'> & { invalid: boolean }>) {
  const t = useTranslations('campaign.wizard');
  const tc = useTranslations('channel');
  const errorText = useCampaignErrorText();
  const id = useId();
  const health = useChannelHealth();
  if (health.isPending) return <Skeleton className="h-11" />;
  if (health.isError) {
    return (
      <Notice tone="danger" live>
        {errorText(health.error)}
      </Notice>
    );
  }
  const options = accountOptions(health.data.items, draft.branchId);
  if (options.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2">
        <Notice tone="warning">{t('noAccount')}</Notice>
        <Button asChild variant="outline">
          <Link href="/cai-dat/kenh-zalo">{t('connect')}</Link>
        </Button>
        <FieldError id={`${id}-error`} show={invalid} text={t('errors.account')} />
      </div>
    );
  }
  const selected = options.find((o) => o.id === draft.channelAccountId);
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {t('account')}
      </label>
      <select
        id={id}
        className={SEGMENT_SELECT}
        value={selected?.id ?? ''}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onChange={(e) => dispatch({ type: 'set', patch: { channelAccountId: e.target.value } })}
      >
        <option value="" disabled>
          {t('accountPlaceholder')}
        </option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
      {selected !== undefined && selected.state !== 'connected' ? (
        <p className="text-sm text-ink-muted">
          {t('accountState', { state: tc(`state.${selected.state}`) })}
        </p>
      ) : null}
      <FieldError id={`${id}-error`} show={invalid} text={t('errors.account')} />
    </div>
  );
}
