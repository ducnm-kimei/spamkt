'use client';

import {
  SERVICE_PACKAGE_IMPORT_ERRORS_MAX,
  type ServicePackageImportPreview,
  type ServicePackageImportStatus,
} from '@spamkt/shared';
import { useId, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import {
  groupPackageRowErrors,
  packageImportProblem,
  useConfirmPackageImport,
  usePackageImportPreview,
  usePackageImportStatus,
  usePackageImportTemplate,
  type PackageImportProblem,
} from '@/lib/booking/package-import';
import { checkImportFile } from '@/lib/customers/import';

export function PackageImportDialog({
  open,
  onOpenChange,
}: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void }>) {
  const t = useTranslations('settings.booking.packages.import');
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('title')}
      className="max-w-2xl max-h-[90dvh] overflow-y-auto"
      footer={
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          {t('close')}
        </Button>
      }
    >
      {open ? <ImportBody /> : null}
    </Dialog>
  );
}

function RowErrors({
  errors,
}: Readonly<{
  errors: ServicePackageImportPreview['errors'] | ServicePackageImportStatus['errors'];
}>) {
  const t = useTranslations('settings.booking.packages.import');
  if (errors.length === 0) return null;
  return (
    <ul className="max-h-80 overflow-y-auto text-sm">
      {errors.map((error) => (
        <li key={`${error.row}:${error.code}`}>
          {t('rowLine', { row: error.row, label: t(`rowError.${error.code}`) })}
        </li>
      ))}
    </ul>
  );
}

function Preview({
  preview,
  pending,
  onConfirm,
  onBack,
}: Readonly<{
  preview: ServicePackageImportPreview;
  pending: boolean;
  onConfirm: () => void;
  onBack: () => void;
}>) {
  const t = useTranslations('settings.booking.packages.import');
  const inert = preview.valid === 0 || pending;
  return (
    <div className="flex flex-col gap-4">
      <dl className="grid grid-cols-3 gap-3">
        {(['valid', 'duplicate', 'invalid'] as const).map((key) => (
          <div key={key}>
            <dt className="text-sm text-ink-muted">{t(key)}</dt>
            <dd className="text-lg font-semibold">{preview[key]}</dd>
          </div>
        ))}
      </dl>
      {preview.errors.length > 0 ? (
        <>
          <ul className="flex flex-col gap-1 text-sm">
            {groupPackageRowErrors(preview.errors).map(({ code, count }) => (
              <li key={code}>
                {t(`rowError.${code}`)}: {count}
              </li>
            ))}
          </ul>
          <RowErrors errors={preview.errors} />
        </>
      ) : null}
      {preview.errors.length === SERVICE_PACKAGE_IMPORT_ERRORS_MAX ? (
        <p className="text-sm text-ink-muted">{t('more')}</p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" aria-disabled={pending} onClick={onBack}>
          {t('back')}
        </Button>
        <Button
          aria-disabled={inert}
          onClick={() => {
            if (!inert) onConfirm();
          }}
        >
          {t('confirm', { count: preview.valid })}
        </Button>
      </div>
    </div>
  );
}

function ImportBody() {
  const t = useTranslations('settings.booking.packages.import');
  const fileId = useId();
  const hintId = useId();
  const progressId = useId();
  const problemId = useId();
  const [preview, setPreview] = useState<ServicePackageImportPreview | null>(null);
  const [statusId, setStatusId] = useState<string | null>(null);
  const [problem, setProblem] = useState<PackageImportProblem | null>(null);
  const template = usePackageImportTemplate();
  const upload = usePackageImportPreview();
  const confirm = useConfirmPackageImport();
  const query = usePackageImportStatus(statusId);
  const status = query.data ?? (statusId ? confirm.data : undefined);
  const currentProblem = query.isError ? packageImportProblem(query.error) : problem;

  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file || upload.isPending) return;
    const invalid = checkImportFile(file);
    setProblem(invalid);
    if (invalid) return;
    upload.mutate(file, {
      onSuccess: setPreview,
      onError: (error) => setProblem(packageImportProblem(error)),
    });
  };
  const confirmPreview = () => {
    if (!preview || preview.valid === 0 || confirm.isPending) return;
    setProblem(null);
    confirm.mutate(preview.id, {
      onSuccess: (result) => setStatusId(result.id),
      onError: (error) => setProblem(packageImportProblem(error)),
    });
  };

  return (
    <div className="flex flex-col gap-4">
      {currentProblem ? (
        <div id={problemId}>
          <Notice tone="danger" live>
            {t(`error.${currentProblem}`)}
          </Notice>
        </div>
      ) : null}
      {statusId === null ? (
        preview ? (
          <Preview
            preview={preview}
            pending={confirm.isPending}
            onConfirm={confirmPreview}
            onBack={() => {
              setPreview(null);
              setProblem(null);
            }}
          />
        ) : (
          <>
            <Button
              variant="outline"
              aria-disabled={template.isPending}
              onClick={() => {
                setProblem(null);
                template.mutate(undefined, {
                  onError: (error) => setProblem(packageImportProblem(error)),
                });
              }}
            >
              {t('template')}
            </Button>
            <div className="flex flex-col gap-1" aria-busy={upload.isPending}>
              <label htmlFor={fileId} className="text-sm font-medium">
                {t('fileLabel')}
              </label>
              <Input
                id={fileId}
                type="file"
                accept=".xlsx"
                disabled={upload.isPending}
                aria-invalid={currentProblem === 'fileInvalid'}
                aria-describedby={
                  currentProblem === 'fileInvalid' ? `${hintId} ${problemId}` : hintId
                }
                onChange={chooseFile}
              />
              <p id={hintId} className="text-sm text-ink-muted">
                {t('templateHint')}
              </p>
            </div>
          </>
        )
      ) : status && !query.isError ? (
        status.status === 'completed' ? (
          <>
            <p role="status">
              {t('result', {
                created: status.created,
                updated: status.updated,
                invalid: status.invalid,
              })}
            </p>
            <RowErrors errors={status.errors} />
          </>
        ) : status.status === 'failed' || status.status === 'expired' ? (
          <Notice tone="danger" live>
            {t(status.status === 'failed' ? 'failed' : 'expiredRun')}
          </Notice>
        ) : (
          <>
            <progress
              max={status.rowCount}
              value={status.processedRows}
              aria-labelledby={progressId}
              className="w-full"
            />
            <p id={progressId} role="status">
              {t('progress', { done: status.processedRows, total: status.rowCount })}
            </p>
            <p className="text-sm text-ink-muted">{t('background')}</p>
          </>
        )
      ) : null}
    </div>
  );
}
