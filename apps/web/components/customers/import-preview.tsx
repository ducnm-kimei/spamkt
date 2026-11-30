'use client';

import type { CustomerImportPreview, CustomerImportStatus } from '@spamkt/shared';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { groupRowErrors } from '@/lib/customers/import';

export function ImportPreview({
  preview,
  onConfirm,
  onBack,
  pending,
}: Readonly<{
  preview: CustomerImportPreview;
  onConfirm: () => void;
  onBack: () => void;
  pending: boolean;
}>) {
  const t = useTranslations('customers.import');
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
            {groupRowErrors(preview.errors).map(({ code, count }) => (
              <li key={code}>
                {t(`rowError.${code}`)}: {count}
              </li>
            ))}
          </ul>
          <ErrorRows errors={preview.errors} showPhone />
        </>
      ) : null}
      {preview.errors.length === 500 && preview.invalid + preview.duplicate > 500 ? (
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

export function ImportErrorRows({ errors }: Readonly<{ errors: CustomerImportStatus['errors'] }>) {
  return errors.length > 0 ? <ErrorRows errors={errors} /> : null;
}

function ErrorRows({
  errors,
  showPhone = false,
}: Readonly<{ errors: CustomerImportPreview['errors']; showPhone?: boolean }>) {
  const t = useTranslations('customers.import');
  return (
    <div className="max-h-80 overflow-y-auto">
      <Table stackOnPhone>
        <TableHeader>
          <TableRow>
            <TableHead>{t('columns.row')}</TableHead>
            <TableHead>{t('columns.error')}</TableHead>
            {showPhone ? <TableHead>{t('columns.phone')}</TableHead> : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {errors.map((error) => (
            <TableRow key={`${error.row}:${error.code}`}>
              <TableCell label={t('columns.row')}>{error.row}</TableCell>
              <TableCell label={t('columns.error')}>{t(`rowError.${error.code}`)}</TableCell>
              {showPhone ? (
                <TableCell label={t('columns.phone')}>{error.phoneMasked ?? '—'}</TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
