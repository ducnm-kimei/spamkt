'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { can, type Me } from '@/lib/auth/use-me';
import { useAssigneeOptions, useCustomerTagDefs } from '@/lib/inbox/queries';
import {
  downloadExport,
  exportProblem,
  useCreateExport,
  useExportStatus,
  type ExportProblem,
} from '@/lib/customers/export';
import type { CustomerListFilters } from '@/lib/customers/queries';
import { useAuthSession } from '@/lib/auth/auth-provider';

export function ExportDialog({
  open,
  onOpenChange,
  filters,
  searching,
  me,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filters: CustomerListFilters;
  searching: boolean;
  me: Me;
}>) {
  const t = useTranslations('customers.export');
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('title')}
      className="max-h-[90dvh] max-w-2xl overflow-y-auto"
      footer={
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          {t('close')}
        </Button>
      }
    >
      {open ? (
        <ExportBody filters={filters} searching={searching} me={me} onOpenChange={onOpenChange} />
      ) : null}
    </Dialog>
  );
}

function ExportBody({
  filters,
  searching,
  me,
  onOpenChange,
}: Readonly<{
  filters: CustomerListFilters;
  searching: boolean;
  me: Me;
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('customers.export');
  const customersT = useTranslations('customers');
  const session = useAuthSession();
  const tags = useCustomerTagDefs(true);
  const staff = useAssigneeOptions(can(me, 'user.manage'));
  const create = useCreateExport();
  const [statusId, setStatusId] = useState<string | null>(null);
  const [problem, setProblem] = useState<ExportProblem | null>(null);
  const [downloadProblem, setDownloadProblem] = useState(false);
  const statusQuery = useExportStatus(statusId);
  const status = statusQuery.data;
  const queryProblem = statusQuery.isError ? exportProblem(statusQuery.error) : null;
  const currentProblem = problem ?? queryProblem;

  const tagName = tags.data?.find((tag) => tag.id === filters.tagId)?.name ?? filters.tagId ?? '';
  const assigneeName =
    staff.data?.find((user) => user.id === filters.assigneeUserId)?.fullName ??
    filters.assigneeUserId ??
    '';
  const activeFilters = [
    filters.tagId ? t('filterTag', { value: tagName }) : null,
    filters.source ? t('filterSource', { value: customersT(`source.${filters.source}`) }) : null,
    filters.tier ? t('filterTier', { value: customersT(`tier.${filters.tier}`) }) : null,
    filters.stage ? t('filterStage', { value: customersT(`stage.${filters.stage}`) }) : null,
    filters.assigneeUserId ? t('filterAssignee', { value: assigneeName }) : null,
  ].flatMap((value) => (value ? [value] : []));

  const startExport = () => {
    if (create.isPending) return;
    setProblem(null);
    create.mutate(filters, {
      onSuccess: (result) => setStatusId(result.id),
      onError: (error) => setProblem(exportProblem(error)),
    });
  };
  const resetToConfirm = () => {
    setStatusId(null);
    setProblem(null);
    setDownloadProblem(false);
    create.reset();
  };
  const startDownload = () => {
    if (!statusId) return;
    setDownloadProblem(false);
    void downloadExport(session, statusId).catch(() => setDownloadProblem(true));
  };

  return (
    <div className="flex flex-col gap-4">
      {currentProblem ? (
        <Notice tone="danger" live>
          {t(`error.${currentProblem}`)}
        </Notice>
      ) : null}
      {downloadProblem ? (
        <Notice tone="danger" live>
          {t('error.download')}
        </Notice>
      ) : null}
      {statusId === null ? (
        <>
          <h3 className="text-base font-semibold">{t('confirmTitle')}</h3>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">{t('filters')}</p>
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {activeFilters.length > 0 ? (
                activeFilters.map((filter) => <li key={filter}>{filter}</li>)
              ) : (
                <li>{t('all')}</li>
              )}
            </ul>
          </div>
          {searching ? <Notice tone="warning">{t('searchIgnored')}</Notice> : null}
          <p className="text-sm text-ink-muted">{t('limits')}</p>
          <p className="text-sm text-ink-muted">{t('masked')}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t('cancel')}
            </Button>
            <Button aria-disabled={create.isPending} onClick={startExport}>
              {t('start')}
            </Button>
          </div>
        </>
      ) : statusQuery.isError ? (
        <Button variant="outline" onClick={resetToConfirm}>
          {t('again')}
        </Button>
      ) : status?.status === 'ready' ? (
        <>
          <p role="status">{t('ready', { count: status.rowCount })}</p>
          <p className="text-sm text-ink-muted">{t('expiry')}</p>
          <Button aria-disabled={false} onClick={startDownload}>
            {t('download')}
          </Button>
        </>
      ) : status?.status === 'failed' ? (
        <>
          <Notice tone="danger" live>
            {t('failed')}
          </Notice>
          <Button variant="outline" onClick={resetToConfirm}>
            {t('again')}
          </Button>
        </>
      ) : status?.status === 'expired' ? (
        <>
          <p role="status">{t('expired')}</p>
          <Button variant="outline" onClick={resetToConfirm}>
            {t('again')}
          </Button>
        </>
      ) : (
        <p role="status">{t('running')}</p>
      )}
    </div>
  );
}
