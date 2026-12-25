'use client';

import {
  CUSTOMER_MATCH_KINDS,
  CUSTOMER_MATCH_REASONS,
  type CustomerMatchImport,
  type CustomerMatchOutcome,
  type CustomerMatchRow,
} from '@spamkt/shared';
import Link from 'next/link';
import { type ChangeEvent, useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs } from '@/components/ui/tabs';
import { checkImportFile, importProblem, type ImportProblem } from '@/lib/customers/import';
import {
  lastMatchImport,
  useConfirmMatch,
  useMatchDownload,
  useMatchPreview,
  useMatchRows,
  useMatchStatus,
  useMatchTemplate,
} from '@/lib/customers/match-import';

/** Matches the spa's own list to customers it already has: upload, preview, confirm, results. */
export function MatchImport() {
  const t = useTranslations('customers.matchImport');
  const errors = useTranslations('customers.import.error');
  const [id, setId] = useState<string | null>(null);
  const [problem, setProblem] = useState<ImportProblem | null>(null);
  const confirm = useConfirmMatch();
  const query = useMatchStatus(id);
  const shown = query.isError ? importProblem(query.error) : problem;
  const back = () => {
    setId(null);
    setProblem(null);
  };
  return (
    <div className="flex flex-col gap-4">
      {shown ? (
        <Notice tone="danger" live>
          {errors(shown)}
        </Notice>
      ) : null}
      {id === null ? (
        <Upload onPreview={setId} onProblem={setProblem} />
      ) : query.data ? (
        <>
          <Summary data={query.data} />
          <Results key={id} data={query.data} onProblem={setProblem} />
          <div className="flex flex-wrap justify-end gap-2">
            {query.data.status === 'running' ? null : (
              <Button variant="outline" onClick={back}>
                {t('back')}
              </Button>
            )}
            {query.data.status === 'previewed' ? (
              <Button
                aria-disabled={confirm.isPending || query.data.matched === 0}
                onClick={() => {
                  if (confirm.isPending || query.data.matched === 0) return;
                  setProblem(null);
                  confirm.mutate(id, { onError: (error) => setProblem(importProblem(error)) });
                }}
              >
                {t('confirm', { count: query.data.matched })}
              </Button>
            ) : null}
          </div>
        </>
      ) : query.isError ? (
        <Button variant="outline" onClick={back}>
          {t('back')}
        </Button>
      ) : null}
    </div>
  );
}

export function Upload({
  onPreview,
  onProblem,
  intro,
}: Readonly<{
  /** Replaces the text and hides the last result: the list goes into a segment. */
  intro?: string;
  onPreview: (id: string) => void;
  onProblem: (problem: ImportProblem | null) => void;
}>) {
  const t = useTranslations('customers.matchImport');
  const hint = useTranslations('customers.import');
  const fileId = useId();
  const hintId = useId();
  const [last] = useState(lastMatchImport);
  const template = useMatchTemplate();
  const upload = useMatchPreview();
  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file || upload.isPending) return;
    const invalid = checkImportFile(file);
    onProblem(invalid);
    if (invalid) return;
    upload.mutate(file, {
      onSuccess: (preview) => onPreview(preview.id),
      onError: (error) => onProblem(importProblem(error)),
    });
  };
  return (
    <>
      <p className="text-sm">{intro ?? t('intro')}</p>
      <Button
        variant="outline"
        aria-disabled={template.isPending}
        onClick={() => {
          onProblem(null);
          template.mutate(undefined, { onError: (error) => onProblem(importProblem(error)) });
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
          aria-describedby={hintId}
          onChange={chooseFile}
        />
        <p id={hintId} className="text-sm text-ink-muted" role="status">
          {upload.isPending ? t('reading') : hint('templateHint')}
        </p>
      </div>
      {last && intro === undefined ? (
        <Button variant="outline" onClick={() => onPreview(last)}>
          {t('last')}
        </Button>
      ) : null}
    </>
  );
}

export function Summary({ data }: Readonly<{ data: CustomerMatchImport }>) {
  const t = useTranslations('customers.matchImport');
  const progressId = useId();
  return (
    <>
      <dl className="grid grid-cols-2 gap-3">
        {(['matched', 'unmatched'] as const).map((key) => (
          <div key={key}>
            <dt className="text-sm text-ink-muted">{t(key)}</dt>
            <dd className="text-lg font-semibold">{data[key]}</dd>
          </div>
        ))}
      </dl>
      {data.status === 'previewed' ? <Notice tone="info">{t('previewNote')}</Notice> : null}
      {data.status === 'running' ? (
        <>
          <progress
            max={data.rowCount}
            value={data.processedRows}
            aria-labelledby={progressId}
            className="w-full"
          />
          <p id={progressId} role="status">
            {t('progress', { done: data.processedRows, total: data.rowCount })}
          </p>
          <p className="text-sm text-ink-muted">{t('background')}</p>
        </>
      ) : null}
      {data.status === 'completed' ? (
        <p role="status">{t('result', { applied: data.applied, unmatched: data.unmatched })}</p>
      ) : null}
      {data.status === 'failed' ? (
        <Notice tone="danger" live>
          {t('failed', { applied: data.applied })}
        </Notice>
      ) : null}
      {data.status === 'expired' ? <Notice tone="danger">{t('expiredRun')}</Notice> : null}
      {data.fileAvailable ? null : <p className="text-sm text-ink-muted">{t('fileGone')}</p>}
    </>
  );
}

export function Results({
  data,
  onProblem,
}: Readonly<{ data: CustomerMatchImport; onProblem: (problem: ImportProblem | null) => void }>) {
  const t = useTranslations('customers.matchImport');
  const errors = useTranslations('customers.import.error');
  const panelId = useId();
  const filterId = useId();
  const [outcome, setOutcome] = useState<CustomerMatchOutcome>('matched');
  const [filter, setFilter] = useState('');
  const rows = useMatchRows(data.id, outcome, filter);
  const download = useMatchDownload(data.id);
  const items = rows.data?.pages.flatMap((page) => page.items) ?? [];
  const options =
    outcome === 'matched'
      ? CUSTOMER_MATCH_KINDS.map((key) => [key, t(`by.${key}`), data.matchedBy[key]] as const)
      : CUSTOMER_MATCH_REASONS.map((key) => [key, t(`reason.${key}`), data.reasons[key]] as const);
  return (
    <>
      <Tabs
        label={t('lists')}
        items={(['matched', 'unmatched'] as const).map((value) => ({
          value,
          label: t(value),
          panelId,
        }))}
        value={outcome}
        onChange={(value) => {
          setOutcome(value as CustomerMatchOutcome);
          setFilter('');
        }}
      />
      <div id={panelId} role="tabpanel" aria-label={t(outcome)} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={filterId} className="text-sm font-medium">
            {t('filter')}
          </label>
          <select
            id={filterId}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="h-10 rounded-md border border-line bg-surface-raised px-3 text-base text-ink pointer-fine:text-sm max-w-full"
          >
            <option value="">{t('all', { count: data[outcome] })}</option>
            {options.map(([key, label, count]) =>
              count ? (
                <option key={key} value={key}>
                  {t('filterItem', { label, count })}
                </option>
              ) : null,
            )}
          </select>
          {data.fileAvailable ? (
            <Button
              variant="outline"
              aria-disabled={download.isPending}
              onClick={() => {
                if (download.isPending) return;
                onProblem(null);
                download.mutate(outcome, { onError: (error) => onProblem(importProblem(error)) });
              }}
            >
              {t('download')}
            </Button>
          ) : null}
        </div>
        {rows.isError ? (
          <Notice tone="danger" live>
            {errors(importProblem(rows.error))}
          </Notice>
        ) : null}
        {rows.isSuccess && items.length === 0 ? (
          <p className="text-sm text-ink-muted">{t('empty')}</p>
        ) : null}
        {items.length > 0 ? <RowTable items={items} outcome={outcome} /> : null}
        {rows.hasNextPage ? (
          <Button
            variant="outline"
            aria-disabled={rows.isFetchingNextPage}
            onClick={() => {
              if (!rows.isFetchingNextPage) void rows.fetchNextPage();
            }}
          >
            {t('more')}
          </Button>
        ) : null}
      </div>
    </>
  );
}

function RowTable({
  items,
  outcome,
}: Readonly<{ items: CustomerMatchRow[]; outcome: CustomerMatchOutcome }>) {
  const t = useTranslations('customers.matchImport');
  const matched = outcome === 'matched';
  const fields = (names: CustomerMatchRow['filled']) =>
    names.map((name) => t(`field.${name}`)).join(', ');
  const customerLink = (row: CustomerMatchRow) =>
    row.customer ? (
      <Link className="text-brand underline" href={`/khach-hang/${row.customer.id}`}>
        {row.customer.name ?? t('unknownCustomer')}
      </Link>
    ) : null;
  return (
    <div className="max-h-96 overflow-y-auto">
      <Table stackOnPhone>
        <TableHeader>
          <TableRow>
            <TableHead>{t('columns.row')}</TableHead>
            <TableHead>{t('columns.file')}</TableHead>
            {matched ? <TableHead>{t('columns.customer')}</TableHead> : null}
            <TableHead>{t(matched ? 'columns.by' : 'columns.reason')}</TableHead>
            {matched ? <TableHead>{t('columns.changes')}</TableHead> : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((row) => (
            <TableRow key={row.row}>
              <TableCell label={t('columns.row')}>{row.row}</TableCell>
              <TableCell label={t('columns.file')}>
                {[row.code, row.name, row.phoneMasked].filter(Boolean).join(' · ') || '—'}
              </TableCell>
              {matched ? (
                <TableCell label={t('columns.customer')}>{customerLink(row)}</TableCell>
              ) : null}
              <TableCell label={t(matched ? 'columns.by' : 'columns.reason')}>
                {row.matchedBy ? t(`by.${row.matchedBy}`) : null}
                {row.reason ? t(`reason.${row.reason}`) : null}
                {!matched && row.customer ? (
                  <span className="block text-sm">
                    {t('hint')}
                    {customerLink(row)}
                  </span>
                ) : null}
              </TableCell>
              {matched ? (
                <TableCell label={t('columns.changes')}>
                  <span className="flex flex-col text-sm">
                    {row.filled.length > 0 ? (
                      <span>{t('filled', { fields: fields(row.filled) })}</span>
                    ) : null}
                    {row.kept.length > 0 ? (
                      <span>{t('kept', { fields: fields(row.kept) })}</span>
                    ) : null}
                    {row.warning ? <span>{t(`warning.${row.warning}`)}</span> : null}
                  </span>
                </TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
