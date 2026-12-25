'use client';

import { Filter } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_ERROR_CODES } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { Skeleton } from '@/components/ui/skeleton';
import { tabClassName } from '@/components/ui/tabs';
import { ApiError } from '@/lib/api/client';
import type { Me } from '@/lib/auth/use-me';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { branchNameOf, formatCampaignTime } from '@/lib/campaign/model';
import {
  canEditSegment,
  parseSegmentStatus,
  segmentScopes,
  type Segment,
  type SegmentStatus,
} from '@/lib/campaign/segment';
import { usePatchSegment, useSegmentList } from '@/lib/campaign/segment-queries';
import { SegmentEditor } from './segment-editor';
import { canUploadSegment, SegmentUpload } from './segment-upload';

const TABS: readonly SegmentStatus[] = ['active', 'archived'];

export function SegmentListPage({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('campaign');
  const router = useRouter();
  const search = useSearchParams();
  const status = parseSegmentStatus(search.get('trang-thai'));
  const list = useSegmentList(status);
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const disabled =
    list.error instanceof ApiError && list.error.code === CAMPAIGN_ERROR_CODES.CAMPAIGN_DISABLED;
  const empty = status === 'archived' ? 'emptyArchived' : 'empty';
  const editing = search.get('sua');
  const scopes = segmentScopes(me);
  const canCreate = scopes.tenantWide || scopes.branches.length > 0;

  return (
    <div className="flex flex-col gap-6">
      <div className={editing ? 'flex flex-col gap-6 phone:hidden' : 'flex flex-col gap-6'}>
        <Button asChild variant="ghost" size="sm" className="self-start">
          <Link href="/campaign">← {t('detail.back')}</Link>
        </Button>
        <PageHeading
          title={t('segment.title')}
          actions={
            canCreate ? (
              <div className="flex flex-wrap gap-2">
                {canUploadSegment(me) ? (
                  <Button asChild variant="outline">
                    <Link href="/campaign/segment?sua=tai-len">{t('segment.upload.open')}</Link>
                  </Button>
                ) : null}
                <Button asChild>
                  <Link href="/campaign/segment?sua=moi">+ {t('segment.form.new')}</Link>
                </Button>
              </div>
            ) : null
          }
        />
        <div
          role="tablist"
          aria-label={t('segment.tabs.label')}
          className="flex flex-wrap gap-1 border-b border-line"
        >
          {TABS.map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={tab === status}
              className={tabClassName(tab === status)}
              onClick={() =>
                router.replace(
                  tab === 'archived' ? '/campaign/segment?trang-thai=luu-tru' : '/campaign/segment',
                  { scroll: false },
                )
              }
            >
              {t(`segment.tabs.${tab}`)}
            </button>
          ))}
        </div>

        {list.isPending ? (
          <div role="status" aria-label={t('segment.loading')} className="flex flex-col gap-4">
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
        ) : disabled ? (
          <Notice tone="warning">{t('disabled')}</Notice>
        ) : list.isError ? (
          <div className="flex flex-col items-start gap-3">
            <Notice tone="danger" live>
              {t('segment.loadError')}
            </Notice>
            <Button variant="outline" onClick={() => void list.refetch()}>
              {t('retry')}
            </Button>
          </div>
        ) : items.length === 0 && !list.hasNextPage ? (
          <EmptyState
            icon={Filter}
            title={t(`segment.${empty}.title`)}
            description={t(`segment.${empty}.body`)}
          />
        ) : (
          <>
            <ul className="flex flex-col gap-4">
              {items.map((segment) => (
                <SegmentRow key={segment.id} segment={segment} me={me} />
              ))}
            </ul>
            {list.hasNextPage ? (
              <div className="flex justify-center">
                <Button
                  variant="outline"
                  aria-disabled={list.isFetchingNextPage}
                  onClick={() => {
                    if (!list.isFetchingNextPage) void list.fetchNextPage();
                  }}
                >
                  {t('loadMore')}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
      {editing ? (
        <section aria-labelledby="segment-editor-title" className="flex flex-col gap-4">
          <h2 id="segment-editor-title" className="text-xl font-semibold text-ink">
            {editing === 'moi'
              ? t('segment.form.createTitle')
              : editing === 'tai-len'
                ? t('segment.upload.title')
                : t('segment.form.editTitle')}
          </h2>
          {editing === 'tai-len' ? (
            <SegmentUpload me={me} />
          ) : (
            <SegmentEditor key={editing} me={me} id={editing} />
          )}
        </section>
      ) : null}
    </div>
  );
}

// Buttons only show or hide; the server answers 403/404/409.
function SegmentRow({ segment, me }: Readonly<{ segment: Segment; me: Me }>) {
  const t = useTranslations('campaign');
  const errorText = useCampaignErrorText();
  const patch = usePatchSegment();
  const [confirming, setConfirming] = useState(false);
  const editable = canEditSegment(segment, me);
  const scope =
    segment.branchId === null
      ? t('segment.tenantWide')
      : (branchNameOf(me, segment.branchId) ?? t('segment.unknownBranch'));
  const send = (next: SegmentStatus, onSuccess?: () => void) => {
    if (patch.isPending) return;
    patch.mutate(
      { id: segment.id, body: { version: segment.version, status: next } },
      { onSuccess },
    );
  };
  return (
    <li>
      <Card>
        <CardContent className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold text-ink">{segment.name}</h2>
          <p className="text-sm text-ink-muted">
            {`${scope} · ${t('segment.updated', { time: formatCampaignTime(segment.updatedAt) })}`}
          </p>
          {editable && segment.status === 'active' ? (
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline" size="sm">
                <Link href={`/campaign/segment?sua=${segment.id}`}>{t('segment.form.edit')}</Link>
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  patch.reset();
                  setConfirming(true);
                }}
              >
                {t('segment.archive')}
              </Button>
            </div>
          ) : null}
          {editable && segment.status === 'archived' ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                aria-disabled={patch.isPending}
                onClick={() => send('active')}
              >
                {t('segment.restore')}
              </Button>
            </div>
          ) : null}
          {patch.error && !confirming ? (
            <Notice tone="danger" live>
              {errorText(patch.error)}
            </Notice>
          ) : null}
        </CardContent>
      </Card>
      {editable && segment.status === 'active' ? (
        <ConfirmDialog
          open={confirming}
          title={t('segment.archiveDialog.title')}
          body={t('segment.archiveDialog.body')}
          confirmLabel={t('segment.archiveDialog.confirm')}
          cancelLabel={t('segment.archiveDialog.keep')}
          pending={patch.isPending}
          error={patch.error ? errorText(patch.error) : null}
          onConfirm={() => send('archived', () => setConfirming(false))}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </li>
  );
}
