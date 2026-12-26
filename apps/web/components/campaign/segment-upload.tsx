'use client';
// segment-import-spec.md: upload a customer list, check the match, then make it a segment. Unmatched
// phones are looked up on the chosen Zalo account in the background.
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Results, Summary, Upload } from '@/components/customers/match-import';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, type Me } from '@/lib/auth/use-me';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { accountOptions } from '@/lib/campaign/preview';
import { segmentScopes } from '@/lib/campaign/segment';
import { defaultSegmentBranch } from '@/lib/campaign/segment-draft';
import { useUploadSegment } from '@/lib/campaign/segment-queries';
import { useChannelHealth } from '@/lib/channel/queries';
import { importProblem, type ImportProblem } from '@/lib/customers/import';
import { useMatchStatus } from '@/lib/customers/match-import';
import { SEGMENT_SELECT } from './segment-filter-fields';
import { lookupHours } from './segment-list-panel';

/** customer.import at all, and the Zalo accounts to choose from. */
export const canUploadSegment = (me: Me) =>
  me.permissions['customer.import']?.all === true && can(me, 'channel.view');

export function SegmentUpload({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('campaign.segment.upload');
  const errors = useTranslations('customers.import.error');
  const [id, setId] = useState<string | null>(null);
  const [problem, setProblem] = useState<ImportProblem | null>(null);
  const query = useMatchStatus(id);
  const shown = query.isError ? importProblem(query.error) : problem;
  return (
    <div className="flex flex-col gap-4">
      {shown ? (
        <Notice tone="danger" live>
          {errors(shown)}
        </Notice>
      ) : null}
      {id === null || (query.isError && query.data === undefined) ? (
        <Upload
          intro={t('intro')}
          onPreview={(next) => {
            setProblem(null);
            setId(next);
          }}
          onProblem={setProblem}
        />
      ) : query.data ? (
        <>
          <Summary data={query.data} />
          <Results data={query.data} onProblem={setProblem} />
          <Confirm
            me={me}
            importId={id}
            // An upper bound: a row without a phone is only reported.
            lookups={
              LOOKED_UP.reduce((sum, reason) => sum + (query.data.reasons[reason] ?? 0), 0) +
              (query.data.matchedBy.unique_name ?? 0)
            }
            onProblem={setProblem}
            onBack={() => {
              setId(null);
              setProblem(null);
            }}
          />
        </>
      ) : (
        <Skeleton className="h-24" />
      )}
    </div>
  );
}

/** Nobody found, or only by a name: Zalo tells who it is. */
const LOOKED_UP = [
  'not_found',
  'name_many',
  'name_only',
  'name_conflict',
  'name_duplicate_in_file',
] as const;

function Confirm({
  me,
  importId,
  lookups,
  onProblem,
  onBack,
}: Readonly<{
  me: Me;
  importId: string;
  lookups: number;
  onProblem: (problem: ImportProblem | null) => void;
  onBack: () => void;
}>) {
  const t = useTranslations('campaign.segment.upload');
  const ts = useTranslations('campaign.segment');
  const tc = useTranslations('channel');
  const errorText = useCampaignErrorText();
  const router = useRouter();
  const formId = useId();
  const scopes = segmentScopes(me);
  const health = useChannelHealth();
  const upload = useUploadSegment();
  const [name, setName] = useState('');
  const [branchId, setBranchId] = useState(defaultSegmentBranch(scopes));
  const [picked, setPicked] = useState<string | null>(null);
  const [nameMissing, setNameMissing] = useState(false);
  const accounts = accountOptions(health.data?.items ?? [], branchId);
  const account = accounts.find((o) => o.id === picked) ?? accounts[0];
  const save = () => {
    if (upload.isPending || account === undefined) return;
    const length = [...name.trim()].length;
    const bad = length < 1 || length > 120;
    setNameMissing(bad);
    if (bad) return;
    onProblem(null);
    upload.mutate(
      { importId, name: name.trim(), branchId, channelAccountId: account.id },
      {
        onSuccess: (segment) => router.replace(`/campaign/segment?sua=${segment.id}`),
        onError: (error) => {
          const known = importProblem(error);
          if (known !== 'generic' && known !== 'forbidden') onProblem(known);
        },
      },
    );
  };
  const failure =
    upload.error && ['generic', 'forbidden'].includes(importProblem(upload.error))
      ? errorText(upload.error)
      : null;
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={`${formId}-name`} className="text-sm font-medium text-ink">
          {ts('form.name')}
        </label>
        <Input
          id={`${formId}-name`}
          value={name}
          aria-invalid={nameMissing || undefined}
          aria-describedby={nameMissing ? `${formId}-name-error` : undefined}
          onChange={(e) => setName(e.target.value)}
        />
        {nameMissing ? (
          <p id={`${formId}-name-error`} role="alert" className="text-sm text-danger">
            {ts('form.errors.name')}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${formId}-scope`} className="text-sm font-medium text-ink">
          {ts('form.scope')}
        </label>
        <select
          id={`${formId}-scope`}
          className={SEGMENT_SELECT}
          value={branchId ?? ''}
          onChange={(e) => setBranchId(e.target.value === '' ? null : e.target.value)}
        >
          {scopes.tenantWide ? <option value="">{ts('tenantWide')}</option> : null}
          {scopes.branches.map((branch) => (
            <option key={branch.id} value={branch.id}>
              {branch.name}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${formId}-account`} className="text-sm font-medium text-ink">
          {t('account')}
        </label>
        <select
          id={`${formId}-account`}
          className={SEGMENT_SELECT}
          value={account?.id ?? ''}
          onChange={(e) => setPicked(e.target.value)}
        >
          {accounts.map((o) => (
            <option key={o.id} value={o.id}>
              {[
                o.label,
                o.label === o.branchName ? null : o.branchName,
                o.state === 'connected' ? null : tc(`state.${o.state}`),
              ]
                .filter((part) => part !== null)
                .join(' · ')}
            </option>
          ))}
        </select>
        <p className="text-sm text-ink-muted">
          {lookups > 0
            ? t('accountHelp', { count: lookups, hours: lookupHours(lookups) })
            : t('noLookups')}
        </p>
      </div>
      {health.isError && account === undefined ? (
        <Notice tone="danger" live>
          {errorText(health.error)}
        </Notice>
      ) : null}
      {account !== undefined && account.state !== 'connected' ? (
        <Notice tone="warning">{t('disconnected')}</Notice>
      ) : null}
      {health.isSuccess && account === undefined ? (
        <Notice tone="warning">{ts('preview.noAccount')}</Notice>
      ) : null}
      {failure ? (
        <Notice tone="danger" live>
          {failure}
        </Notice>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" aria-disabled={upload.isPending || account === undefined}>
          {t('confirm')}
        </Button>
        <Button type="button" variant="outline" onClick={onBack}>
          {t('back')}
        </Button>
      </div>
    </form>
  );
}
