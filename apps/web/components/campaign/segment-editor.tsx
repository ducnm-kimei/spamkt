'use client';
// S6-13b: create or edit a segment. Client checks only help; the server answers 400/404/409.
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { can, type Me } from '@/lib/auth/use-me';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { branchNameOf } from '@/lib/campaign/model';
import { segmentScopes, type Segment } from '@/lib/campaign/segment';
import {
  addPicked,
  defaultSegmentBranch,
  draftErrors,
  draftFromSegment,
  emptySegmentDraft,
  filterFromDraft,
  filterVersionOf,
  removePicked,
  segmentCreateBody,
  segmentPatchBody,
  type DraftError,
  type SegmentDraft,
} from '@/lib/campaign/segment-draft';
import { useCreateSegment, usePatchSegment, useSegment } from '@/lib/campaign/segment-queries';
import { SegmentCustomerPicker } from './segment-customer-picker';
import { SEGMENT_SELECT, SegmentFilterFields } from './segment-filter-fields';
import { SegmentPreview } from './segment-preview';
import { SegmentListPanel } from './segment-list-panel';

const LIST = '/campaign/segment';
const TENANT = 'tenant';

export function SegmentEditor({ me, id }: Readonly<{ me: Me; id: string }>) {
  const t = useTranslations('campaign');
  const creating = id === 'moi';
  const segment = useSegment(id, !creating);
  if (creating) return <SegmentForm key="moi" me={me} segment={null} />;
  if (segment.isPending) {
    return (
      <div role="status" aria-label={t('segment.loading')}>
        <Skeleton className="h-40" />
      </div>
    );
  }
  if (segment.isError) {
    const missing = segment.error instanceof ApiError && segment.error.status === 404;
    return (
      <div className="flex flex-col items-start gap-3">
        <Notice tone="danger" live>
          {missing ? t('errors.notFound') : t('segment.loadError')}
        </Notice>
        <Button asChild variant="outline">
          <Link href={LIST}>{t('segment.form.cancel')}</Link>
        </Button>
      </div>
    );
  }
  const s = segment.data;
  return <SegmentForm key={`${s.id}:${s.version}`} me={me} segment={s} />;
}

function SegmentForm({ me, segment }: Readonly<{ me: Me; segment: Segment | null }>) {
  const t = useTranslations('campaign');
  const id = useId();
  const router = useRouter();
  const errorText = useCampaignErrorText();
  const create = useCreateSegment();
  const patch = usePatchSegment();
  const scopes = segmentScopes(me);
  const [initial] = useState(() =>
    segment
      ? draftFromSegment(segment)
      : { draft: emptySegmentDraft(defaultSegmentBranch(scopes)), editable: true },
  );
  const [draft, setDraft] = useState<SegmentDraft>(initial.draft);
  const [savedIds] = useState(() => ({
    include: initial.draft.includeIds,
    exclude: initial.draft.excludeIds,
  }));
  const [errors, setErrors] = useState<DraftError[]>([]);
  const pending = create.isPending || patch.isPending;
  const failure = create.error ?? patch.error;
  const filter = filterFromDraft(draft);
  const onChange = (next: Partial<SegmentDraft>) => setDraft((d) => ({ ...d, ...next }));
  const done = () => router.replace(LIST);

  const save = () => {
    if (pending) return;
    const found = draftErrors(draft);
    setErrors(found);
    if (found.length > 0) return;
    create.reset();
    patch.reset();
    if (segment === null) {
      create.mutate(segmentCreateBody(draft), { onSuccess: done });
      return;
    }
    const body = segmentPatchBody(segment, draft, initial.editable);
    if (body === null) done();
    else patch.mutate({ id: segment.id, body }, { onSuccess: done });
  };

  const scopeName = (branchId: string | null) =>
    branchId === null
      ? t('segment.tenantWide')
      : (branchNameOf(me, branchId) ?? t('segment.unknownBranch'));

  return (
    <form
      noValidate
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-name`} className="text-sm font-medium text-ink">
          {t('segment.form.name')}
        </label>
        <Input
          id={`${id}-name`}
          autoFocus
          value={draft.name}
          aria-invalid={errors.includes('name') || undefined}
          onChange={(e) => onChange({ name: e.target.value })}
        />
      </div>
      {segment === null ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-scope`} className="text-sm font-medium text-ink">
            {t('segment.form.scope')}
          </label>
          <select
            id={`${id}-scope`}
            className={SEGMENT_SELECT}
            value={draft.branchId ?? TENANT}
            onChange={(e) =>
              onChange({ branchId: e.target.value === TENANT ? null : e.target.value })
            }
          >
            {scopes.tenantWide ? <option value={TENANT}>{t('segment.tenantWide')}</option> : null}
            {scopes.branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium text-ink">{t('segment.form.scope')}</p>
          <p className="text-sm text-ink">{scopeName(segment.branchId)}</p>
        </div>
      )}
      {initial.editable ? (
        <>
          {draft.importId === null ? (
            <SegmentFilterFields
              draft={draft}
              onChange={onChange}
              showTags={can(me, 'customer.view')}
            />
          ) : (
            <SegmentListPanel me={me} importId={draft.importId} />
          )}
          {can(me, 'customer.view') ? (
            <>
              {draft.importId === null ? (
                <SegmentCustomerPicker
                  kind="include"
                  ids={draft.includeIds}
                  savedIds={savedIds.include}
                  otherIds={draft.excludeIds}
                  onlyIncluded={filter.onlyIncluded === true}
                  onAdd={(id) => setDraft((d) => addPicked(d, 'include', id))}
                  onRemove={(id) => setDraft((d) => removePicked(d, 'include', id))}
                />
              ) : null}
              <SegmentCustomerPicker
                kind="exclude"
                ids={draft.excludeIds}
                savedIds={savedIds.exclude}
                otherIds={draft.includeIds}
                onlyIncluded={filter.onlyIncluded === true}
                onAdd={(id) => setDraft((d) => addPicked(d, 'exclude', id))}
                onRemove={(id) => setDraft((d) => removePicked(d, 'exclude', id))}
              />
            </>
          ) : (
            <>
              <Notice>{t('segment.picker.noViewPermission')}</Notice>
              {draft.includeIds.length > 0 || draft.excludeIds.length > 0 ? (
                <p className="text-sm text-ink-muted">
                  {t('segment.picker.manualCount', {
                    include: draft.includeIds.length,
                    exclude: draft.excludeIds.length,
                  })}
                </p>
              ) : null}
            </>
          )}
          {draftErrors(draft).every((e) => e === 'name') ? (
            <SegmentPreview
              me={me}
              branchId={draft.branchId}
              source={{ filter, filterVersion: filterVersionOf(filter) }}
            />
          ) : (
            <p className="text-sm text-ink-muted">{t('segment.preview.fixFilter')}</p>
          )}
        </>
      ) : (
        <Notice tone="warning">{t('segment.form.notEditable')}</Notice>
      )}
      {errors.length > 0 ? (
        <div role="alert" className="flex flex-col gap-1 text-sm text-danger">
          {errors.map((key) => (
            <p key={key}>{t(`segment.form.errors.${key}`)}</p>
          ))}
        </div>
      ) : null}
      {failure ? (
        <Notice tone="danger" live>
          {errorText(failure)}
        </Notice>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" aria-disabled={pending}>
          {t('segment.form.save')}
        </Button>
        <Button asChild variant="ghost">
          <Link href={LIST}>{t('segment.form.cancel')}</Link>
        </Button>
      </div>
    </form>
  );
}
