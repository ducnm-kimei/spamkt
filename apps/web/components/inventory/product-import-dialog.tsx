'use client';

import {
  PRODUCT_IMPORT_ERRORS_MAX,
  type ProductImportPreview,
  type ProductImportStatus,
} from '@spamkt/shared';
import Link from 'next/link';
import { useId, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { checkImportFile } from '@/lib/customers/import';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import {
  groupProductRowErrors,
  productImportProblem,
  useConfirmProductImport,
  useProductImportPreview,
  useProductImportTemplate,
  type ProductImportProblem,
} from '@/lib/inventory/product-import';

type Failure = { problem: ProductImportProblem; error: unknown };

export function ProductImportDialog({
  open,
  onOpenChange,
}: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void }>) {
  const t = useTranslations('inventory.products.import');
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
}: Readonly<{ errors: ProductImportPreview['errors'] | ProductImportStatus['errors'] }>) {
  const t = useTranslations('inventory.products.import');
  if (errors.length === 0) return null;
  return (
    <div className="max-h-80 overflow-y-auto">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">{t('errorsCaption')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('columns.row')}</th>
            <th scope="col">{t('columns.reason')}</th>
          </tr>
        </thead>
        <tbody>
          {errors.map((error) => (
            <tr key={`${error.row}:${error.code}`}>
              <td>{t('rowLine', { row: error.row })}</td>
              <td>{t(`rowError.${error.code}`)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ImportBody() {
  const t = useTranslations('inventory.products.import');
  const errorText = useInventoryErrorText();
  const fileId = useId();
  const hintId = useId();
  const problemId = useId();
  const [preview, setPreview] = useState<ProductImportPreview | null>(null);
  const [result, setResult] = useState<ProductImportStatus | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const template = useProductImportTemplate();
  const upload = useProductImportPreview();
  const confirm = useConfirmProductImport();

  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file || upload.isPending) return;
    const invalid = checkImportFile(file);
    if (invalid) {
      setFailure({ problem: invalid, error: null });
      return;
    }
    setFailure(null);
    upload.mutate(file, {
      onSuccess: setPreview,
      onError: (error) => setFailure({ problem: productImportProblem(error), error }),
    });
  };
  const confirmPreview = () => {
    if (!preview || preview.summary.valid === 0 || confirm.isPending) return;
    setFailure(null);
    confirm.mutate(preview.id, {
      onSuccess: setResult,
      onError: (error) => {
        const problem = productImportProblem(error);
        setFailure({ problem, error });
        if (problem === 'expired') setPreview(null);
      },
    });
  };

  const summary = preview?.summary;
  const inert = !summary || summary.valid === 0 || confirm.isPending;

  return (
    <div className="flex flex-col gap-4">
      {failure ? (
        <div id={problemId}>
          <Notice tone="danger" live>
            {failure.problem === 'generic'
              ? errorText(failure.error)
              : t(`error.${failure.problem}`)}
          </Notice>
        </div>
      ) : null}
      {result ? (
        <>
          <p role="status">
            {t('result', {
              created: result.created,
              updated: result.updated,
              documents: result.documents,
            })}
          </p>
          {result.documents === 0 ? (
            <p className="text-sm text-ink-muted">{t('documentsNone')}</p>
          ) : (
            <>
              <Link href="/kho/phieu" className="text-sm underline">
                {t('openDocuments')}
              </Link>
              <p className="text-sm text-ink-muted">{t('openDocumentsHint')}</p>
            </>
          )}
          <RowErrors errors={result.errors} />
        </>
      ) : preview && summary ? (
        <div className="flex flex-col gap-4">
          <dl className="grid grid-cols-3 gap-3">
            {(['valid', 'invalid', 'documents'] as const).map((key) => (
              <div key={key}>
                <dt className="text-sm text-ink-muted">{t(key)}</dt>
                <dd className="text-lg font-semibold">{summary[key]}</dd>
              </div>
            ))}
          </dl>
          <ul className="flex flex-col gap-1 text-sm">
            {(['newProducts', 'existingProducts', 'stockLines', 'linesWithoutCost'] as const).map(
              (key) => (
                <li key={key}>{`${t(key)}: ${summary[key]}`}</li>
              ),
            )}
          </ul>
          <Notice tone="warning">{t('warning')}</Notice>
          {summary.repeatOpeningWarehouses > 0 ? (
            <Notice tone="warning">
              {t('repeatWarning', { count: summary.repeatOpeningWarehouses })}
            </Notice>
          ) : null}
          {preview.errors.length > 0 ? (
            <>
              <ul className="flex flex-col gap-1 text-sm">
                {groupProductRowErrors(preview.errors).map(({ code, count }) => (
                  <li key={code}>{`${t(`rowError.${code}`)}: ${count}`}</li>
                ))}
              </ul>
              <RowErrors errors={preview.errors} />
            </>
          ) : null}
          {preview.errors.length === PRODUCT_IMPORT_ERRORS_MAX ? (
            <p className="text-sm text-ink-muted">{t('more')}</p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              aria-disabled={confirm.isPending}
              onClick={() => {
                if (confirm.isPending) return;
                setPreview(null);
                setFailure(null);
              }}
            >
              {t('back')}
            </Button>
            <Button
              aria-disabled={inert}
              onClick={() => {
                if (!inert) confirmPreview();
              }}
            >
              {t('confirm', { count: summary.valid })}
            </Button>
          </div>
          <p className="text-sm text-ink-muted">{t('confirmHint')}</p>
        </div>
      ) : (
        <>
          <Button
            variant="outline"
            aria-disabled={template.isPending}
            onClick={() => {
              setFailure(null);
              template.mutate(undefined, {
                onError: (error) => setFailure({ problem: productImportProblem(error), error }),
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
              aria-invalid={failure?.problem === 'fileInvalid'}
              aria-describedby={
                failure?.problem === 'fileInvalid' ? `${hintId} ${problemId}` : hintId
              }
              onChange={chooseFile}
            />
            <p id={hintId} className="text-sm text-ink-muted">
              {t('templateHint')}
            </p>
          </div>
        </>
      )}
    </div>
  );
}
