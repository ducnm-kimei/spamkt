'use client';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import {
  segmentsToDraft,
  shiftErrorKey,
  toBody,
  useSaveShiftTemplate,
  useSeedShiftTemplates,
  useShiftTemplates,
  type ShiftTemplate,
} from '@/lib/shift/templates';
import { ShiftTemplateDialog } from './shift-template-dialog';

const range = (template: ShiftTemplate) =>
  template.segments.map((s) => `${s.startsLocal}–${s.endsLocal}`).join(', ');

export function ShiftTemplatesPanel({ branchId }: Readonly<{ branchId: string }>) {
  const t = useTranslations('settings.shifts');
  const errors = useTranslations('settings.shifts.errors');
  const query = useShiftTemplates(branchId);
  const save = useSaveShiftTemplate(branchId);
  const seed = useSeedShiftTemplates(branchId);
  const [editingId, setEditing] = useState<string | 'new' | null>(null);
  const [archivingId, setArchiving] = useState<string | null>(null);
  const [warning, setWarning] = useState<number[]>([]);
  const items = query.data?.items ?? [];
  const editingTemplate =
    editingId && editingId !== 'new' ? (items.find((i) => i.id === editingId) ?? null) : null;
  const editing = editingId === 'new' ? 'new' : editingTemplate;
  const archiving = archivingId ? (items.find((i) => i.id === archivingId) ?? null) : null;
  const active = items.filter((item) => item.status === 'active');
  const archived = items.filter((item) => item.status === 'archived');

  const archive = () => {
    if (!archiving || save.isPending) return;
    save.mutate(
      {
        id: archiving.id,
        body: toBody(
          { name: archiving.name, segments: segmentsToDraft(archiving.segments) },
          archiving.version,
          'archived',
        ),
      },
      { onSuccess: () => setArchiving(null) },
    );
  };
  const restore = (template: ShiftTemplate) => {
    if (save.isPending) return;
    setWarning([]);
    save.mutate({
      id: template.id,
      body: toBody(
        { name: template.name, segments: segmentsToDraft(template.segments) },
        template.version,
        'active',
      ),
    });
  };
  const list = (title: string, rows: ShiftTemplate[]) =>
    rows.length === 0 ? null : (
      <section aria-label={title} className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        <ul className="flex flex-col gap-2">
          {rows.map((row) => (
            <li
              key={row.id}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-surface-raised p-3"
            >
              <div className="min-w-0">
                <p className="truncate font-medium text-ink">{row.name}</p>
                <p className="text-sm text-ink-muted">{range(row)}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {row.status === 'active' ? (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`${t('edit')} ${row.name}`}
                      onClick={() => {
                        save.reset();
                        setEditing(row.id);
                      }}
                    >
                      {t('edit')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`${t('archive')} ${row.name}`}
                      onClick={() => {
                        save.reset();
                        setArchiving(row.id);
                      }}
                    >
                      {t('archive')}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`${t('restore')} ${row.name}`}
                    onClick={() => restore(row)}
                  >
                    {t('restore')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    );

  const inlineError =
    save.isError && !editing && !archiving ? errors(shiftErrorKey(save.error)) : null;
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <CardTitle as="h2">{t('title')}</CardTitle>
          <p className="text-sm text-ink-muted">{t('description')}</p>
        </div>
        <Button
          onClick={() => {
            save.reset();
            setEditing('new');
          }}
        >
          {t('add')}
        </Button>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-5">
        {query.isPending ? (
          <Skeleton role="status" aria-label={t('loading')} className="h-24" />
        ) : null}
        {query.isError ? (
          <Notice tone="danger" live>
            <div className="flex flex-col items-start gap-2">
              <p>{t('loadError', { error: errors(shiftErrorKey(query.error)) })}</p>
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
                {t('retry')}
              </Button>
            </div>
          </Notice>
        ) : null}
        {warning.length > 0 ? (
          <Notice tone="warning" live>
            {t('warning', { positions: warning.join(', ') })}
          </Notice>
        ) : null}
        {inlineError ? (
          <Notice tone="danger" live>
            {inlineError}
          </Notice>
        ) : null}
        {query.data && items.length === 0 ? (
          <EmptyState
            as="h3"
            title={t('empty')}
            description={t('emptyBody')}
            actions={
              query.data.suggestable ? (
                <Button disabled={seed.isPending} onClick={() => seed.mutate()}>
                  {seed.isPending ? t('suggesting') : t('suggest')}
                </Button>
              ) : undefined
            }
          />
        ) : null}
        {seed.isError ? (
          <Notice tone="danger" live>
            {errors(shiftErrorKey(seed.error))}
          </Notice>
        ) : null}
        {list(t('active'), active)}
        {list(t('archived'), archived)}
      </CardContent>
      {editing ? (
        <ShiftTemplateDialog
          key={editing === 'new' ? 'new' : editing.id}
          branchId={branchId}
          template={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(positions) => setWarning(positions)}
        />
      ) : null}
      <ConfirmDialog
        open={archiving !== null}
        title={t('archiveTitle')}
        body={t('archiveBody')}
        confirmLabel={t('archive')}
        pending={save.isPending}
        error={archiving && save.isError ? errors(shiftErrorKey(save.error)) : null}
        onConfirm={archive}
        onClose={() => {
          setArchiving(null);
          save.reset();
        }}
      />
    </Card>
  );
}
