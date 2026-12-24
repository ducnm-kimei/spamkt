'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { portalReloadError, portalErrorKey } from '@/lib/portal/settings';
import { PublicationInput } from './branches-panel';

export interface PublicationRow {
  id: string;
  name: string;
  meta: string | null;
  warning: string | null;
  version: number;
  published: boolean;
  publicDescription: string | null;
  sortOrder: number;
}
export type PublicationSave = {
  id: string;
  version: number;
  published: boolean;
  publicDescription: string | null;
  sortOrder: number;
};
type Namespace = 'settings.portal.publication.packages' | 'settings.portal.publication.products';
interface Saving {
  isPending: boolean;
  mutateAsync: (body: PublicationSave) => Promise<unknown>;
}

export function PublicationPanel({
  namespace,
  rows,
  editable,
  useSave,
}: Readonly<{
  namespace: Namespace;
  rows: PublicationRow[];
  editable: boolean;
  useSave: () => Saving;
}>) {
  const t = useTranslations(namespace);
  const id = useId();
  const [gone, setGone] = useState<string | null>(null);
  return (
    <section aria-labelledby={id} className="rounded-card border border-line bg-surface-raised p-5">
      <h2 id={id} className="mb-4 text-lg font-semibold">
        {t('title')}
      </h2>
      {!editable ? <p className="text-sm text-ink-muted">{t('readOnly')}</p> : null}
      {gone && !rows.some((row) => row.id === gone) ? (
        <Notice tone="danger" live>
          {t('gone')}
        </Notice>
      ) : null}
      {!rows.length ? (
        <p className="text-ink-muted">{t('empty')}</p>
      ) : (
        <ul className="mt-4 flex flex-col gap-4">
          {rows.map((row) => (
            <li key={row.id} className="rounded-control border border-line p-3">
              <div role="group" aria-label={row.name}>
                <h3 className="font-medium">{row.name}</h3>
                {row.meta ? <p className="text-sm text-ink-muted">{row.meta}</p> : null}
                {row.warning ? <p className="text-sm text-warning">{row.warning}</p> : null}
                {editable ? (
                  <PublicationEditor
                    namespace={namespace}
                    row={row}
                    onGone={setGone}
                    useSave={useSave}
                  />
                ) : (
                  <>
                    <p>{t(row.published ? 'published' : 'hidden')}</p>
                    <p>{row.publicDescription}</p>
                    <p>
                      {t('order')}: {row.sortOrder}
                    </p>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const draftOf = (row: PublicationRow) => ({
  published: row.published,
  order: String(row.sortOrder),
});
function PublicationEditor({
  namespace,
  row,
  onGone,
  useSave,
}: Readonly<{
  namespace: Namespace;
  row: PublicationRow;
  onGone: (id: string) => void;
  useSave: () => Saving;
}>) {
  const t = useTranslations(namespace);
  const dialog = useTranslations('settings.portal.publication.dialog');
  const errors = useTranslations('settings.portal.errors');
  const publication = useTranslations('settings.portal.publication');
  const id = useId();
  const save = useSave();
  const { toast } = useToast();
  const [draft, setDraft] = useState(() => draftOf(row));
  const [first, setFirst] = useState<boolean | null>(null);
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [version, setVersion] = useState(row.version);
  if (version !== row.version) {
    setVersion(row.version);
    setDraft(draftOf(row));
  }
  useEffect(() => {
    if (first === null && !save.isPending) trigger.current?.focus();
  }, [first, save.isPending]);
  const order = Number(draft.order);
  const invalidOrder = draft.order === '' || !Number.isInteger(order) || order < 0 || order > 9999;
  const changed = draft.published !== row.published || order !== row.sortOrder;
  const close = () => setFirst(null);
  const open = (element: HTMLElement, publish: boolean) => {
    trigger.current = element;
    setError(null);
    setDescription(row.publicDescription ?? '');
    setFirst(publish);
  };
  // The "Sửa" dialog keeps the saved row state; only first publication uses the draft.
  const dialogBlocked = (invalidOrder && first !== false) || description.length > 1000;
  const submit = async (fromDialog: boolean) => {
    const keep = fromDialog && first === false;
    if (save.isPending || (fromDialog ? dialogBlocked : invalidOrder)) return;
    setError(null);
    try {
      await save.mutateAsync({
        id: row.id,
        version: row.version,
        published: keep ? row.published : fromDialog || draft.published,
        publicDescription: fromDialog ? description : row.publicDescription,
        sortOrder: keep ? row.sortOrder : order,
      });
      setFirst(null);
      toast({ title: t('saved') });
    } catch (failure) {
      const missing = portalReloadError(failure)?.status === 404;
      if (missing) onGone(row.id);
      setError(missing ? t('gone') : errors(portalErrorKey(failure)));
    }
  };
  return (
    <>
      <fieldset disabled={save.isPending} className="mt-3 grid gap-3 md:grid-cols-4">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.published}
            onChange={(event) => {
              if (event.target.checked && !row.publicDescription) open(event.currentTarget, true);
              else setDraft({ ...draft, published: event.target.checked });
            }}
          />
          {t('published')}
        </label>
        <div>
          <p>{t('description')}</p>
          <Button variant="outline" onClick={(event) => open(event.currentTarget, false)}>
            {t('edit')}
          </Button>
        </div>
        <PublicationInput
          label={t('order')}
          type="number"
          min={0}
          max={9999}
          step={1}
          value={draft.order}
          issue={invalidOrder ? publication('errors.order') : null}
          onChange={(event) => setDraft({ ...draft, order: event.target.value })}
        />
        <Button disabled={!changed || invalidOrder} onClick={() => void submit(false)}>
          {t('save')}
        </Button>
      </fieldset>
      {error && first === null ? (
        <Notice tone="danger" live>
          {error}
        </Notice>
      ) : null}
      <Dialog
        open={first !== null}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        title={dialog('title')}
        description={dialog('hint')}
        footer={
          <>
            <Button variant="outline" onClick={close}>
              {dialog('cancel')}
            </Button>
            <Button disabled={save.isPending || dialogBlocked} onClick={() => void submit(true)}>
              {dialog(first ? 'saveAndPublish' : 'save')}
            </Button>
          </>
        }
      >
        <label htmlFor={`${id}-description`}>{t('description')}</label>
        <textarea
          id={`${id}-description`}
          maxLength={1000}
          value={description}
          disabled={save.isPending}
          aria-describedby={`${id}-count`}
          className="min-h-32 w-full rounded-control border border-line bg-surface p-3 text-ink focus-visible:outline-brand"
          onChange={(event) => setDescription(event.target.value)}
        />
        <p id={`${id}-count`} className="text-sm text-ink-muted">
          {dialog('count', { count: description.length })}
        </p>
        {error && first !== null ? (
          <Notice tone="danger" live>
            {error}
          </Notice>
        ) : null}
      </Dialog>
    </>
  );
}
