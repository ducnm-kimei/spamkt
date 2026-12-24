'use client';

import type { CustomerImportPreview } from '@spamkt/shared';
import { useId, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import { MatchImport } from '@/components/customers/match-import';
import { ImportErrorRows, ImportPreview } from '@/components/customers/import-preview';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Tabs } from '@/components/ui/tabs';
import {
  checkImportFile,
  importProblem,
  useConfirmImport,
  useImportPreview,
  useImportStatus,
  useImportTemplate,
  type ImportProblem,
} from '@/lib/customers/import';

export function ImportDialog({
  open,
  onOpenChange,
}: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void }>) {
  const t = useTranslations('customers.import');
  const panelId = useId();
  const [mode, setMode] = useState('create');
  // Mounted at the first visit and only hidden afterwards: switching keeps a preview or progress.
  const [matchVisited, setMatchVisited] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('title')}
      className="max-w-3xl max-h-[90dvh] overflow-y-auto"
      footer={
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          {t('close')}
        </Button>
      }
    >
      {open ? (
        <div className="flex flex-col gap-4">
          <Tabs
            label={t('mode.label')}
            items={(['create', 'match'] as const).map((value) => ({
              value,
              label: t(`mode.${value}`),
              panelId,
            }))}
            value={mode}
            onChange={(value) => {
              setMode(value);
              if (value === 'match') setMatchVisited(true);
            }}
          />
          <div id={panelId} role="tabpanel" aria-label={t(`mode.${mode as 'create' | 'match'}`)}>
            <div hidden={mode === 'match'}>
              <ImportBody />
            </div>
            {matchVisited ? (
              <div hidden={mode !== 'match'}>
                <MatchImport />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}

function ImportBody() {
  const t = useTranslations('customers.import');
  const fileId = useId();
  const hintId = useId();
  const progressId = useId();
  const problemId = useId();
  const [preview, setPreview] = useState<CustomerImportPreview | null>(null);
  const [statusId, setStatusId] = useState<string | null>(null);
  const [problem, setProblem] = useState<ImportProblem | null>(null);
  const template = useImportTemplate();
  const upload = useImportPreview();
  const confirm = useConfirmImport();
  const query = useImportStatus(statusId);
  const status = query.data ?? (statusId ? confirm.data : undefined);
  const currentProblem = query.isError ? importProblem(query.error) : problem;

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
      onError: (error) => setProblem(importProblem(error)),
    });
  };
  const confirmPreview = () => {
    if (!preview || preview.valid === 0 || confirm.isPending) return;
    setProblem(null);
    confirm.mutate(preview.id, {
      onSuccess: (result) => setStatusId(result.id),
      onError: (error) => setProblem(importProblem(error)),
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
          <ImportPreview
            preview={preview}
            onConfirm={confirmPreview}
            onBack={() => {
              setPreview(null);
              setProblem(null);
            }}
            pending={confirm.isPending}
          />
        ) : (
          <>
            <Button
              variant="outline"
              aria-disabled={template.isPending}
              onClick={() => {
                setProblem(null);
                template.mutate(undefined, {
                  onError: (error) => setProblem(importProblem(error)),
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
                duplicate: status.duplicate,
                invalid: status.invalid,
              })}
            </p>
            <ImportErrorRows errors={status.errors} />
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
