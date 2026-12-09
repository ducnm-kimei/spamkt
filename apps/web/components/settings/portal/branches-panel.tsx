'use client';

import { useId, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import {
  nationalPhone,
  portalErrorKey,
  portalReloadError,
  useBranchPhones,
  useUpdatePortalBranch,
  ZALO_URL,
  type PortalBranchRow,
} from '@/lib/portal/settings';

export function BranchesPanel({ rows }: Readonly<{ rows: PortalBranchRow[] }>) {
  const t = useTranslations('settings.portal.publication.branches');
  const id = useId();
  const phones = useBranchPhones();
  const [gone, setGone] = useState<string | null>(null);
  return (
    <section aria-labelledby={id} className="rounded-card border border-line bg-surface-raised p-5">
      <h2 id={id} className="mb-4 text-lg font-semibold">
        {t('title')}
      </h2>
      {gone && !rows.some((row) => row.branchId === gone) ? (
        <Notice tone="danger" live>
          {t('gone')}
        </Notice>
      ) : null}
      {!rows.length ? (
        <p className="text-ink-muted">{t('empty')}</p>
      ) : (
        <ul className="flex flex-col gap-4">
          {rows.map((row) => (
            <li key={row.branchId}>
              <BranchRow
                row={row}
                phone={phones.isError ? null : phones.data?.get(row.branchId)}
                onGone={setGone}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const branchDraft = (row: PortalBranchRow) => ({
  published: row.published,
  phone: nationalPhone(row.publicPhoneE164),
  zalo: row.zaloUrl ?? '',
  order: String(row.sortOrder),
});
function BranchRow({
  row,
  phone,
  onGone,
}: Readonly<{
  row: PortalBranchRow;
  phone: string | null | undefined;
  onGone: (id: string) => void;
}>) {
  const t = useTranslations('settings.portal.publication.branches');
  const errors = useTranslations('settings.portal.errors');
  const publication = useTranslations('settings.portal.publication');
  const save = useUpdatePortalBranch();
  const { toast } = useToast();
  const [draft, setDraft] = useState(() => branchDraft(row));
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(row.version);
  if (version !== row.version) {
    setVersion(row.version);
    setDraft(branchDraft(row));
  }
  const invalidZalo = draft.zalo !== '' && (draft.zalo.length > 200 || !ZALO_URL.test(draft.zalo));
  const order = Number(draft.order);
  const invalidOrder = draft.order === '' || !Number.isInteger(order) || order < 0 || order > 9999;
  const changed =
    draft.published !== row.published ||
    draft.phone !== nationalPhone(row.publicPhoneE164) ||
    draft.zalo !== (row.zaloUrl ?? '') ||
    order !== row.sortOrder;
  const submit = async () => {
    if (save.isPending || !changed || invalidZalo || invalidOrder) return;
    setError(null);
    try {
      await save.mutateAsync({
        branchId: row.branchId,
        version: row.version,
        published: draft.published,
        publicPhone: draft.phone || null,
        zaloUrl: draft.zalo || null,
        sortOrder: order,
      });
      toast({ title: t('saved') });
    } catch (failure) {
      const missing = portalReloadError(failure)?.status === 404;
      if (missing) onGone(row.branchId);
      setError(missing ? t('gone') : errors(portalErrorKey(failure)));
    }
  };
  return (
    <div role="group" aria-label={row.name} className="rounded-control border border-line p-3">
      <h3 className="font-medium">{row.name}</h3>
      <fieldset disabled={save.isPending} className="grid gap-3 md:grid-cols-5">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.published}
            onChange={(event) => setDraft({ ...draft, published: event.target.checked })}
          />
          {t('published')}
        </label>
        {(['phone', 'zalo', 'order'] as const).map((field) => {
          const issue =
            field === 'zalo' && invalidZalo
              ? t('zaloInvalid')
              : field === 'order' && invalidOrder
                ? publication('errors.order')
                : field === 'phone' && error === publication('errors.phone')
                  ? error
                  : null;
          return (
            <PublicationInput
              key={field}
              label={t(field)}
              issue={issue}
              type={field === 'order' ? 'number' : field === 'zalo' ? 'url' : 'text'}
              inputMode={field === 'phone' ? 'tel' : undefined}
              min={0}
              max={9999}
              step={1}
              value={draft[field]}
              onChange={(event) => {
                setError(null);
                setDraft({ ...draft, [field]: event.target.value });
              }}
            />
          );
        })}
        {phone ? (
          <Button
            variant="outline"
            onClick={() => {
              setError(null);
              setDraft({ ...draft, phone: nationalPhone(phone) });
            }}
          >
            {t('usePhone')}
          </Button>
        ) : null}
        <Button disabled={!changed || invalidZalo || invalidOrder} onClick={() => void submit()}>
          {t('save')}
        </Button>
      </fieldset>
      {error && error !== publication('errors.phone') ? (
        <Notice tone="danger" live>
          {error}
        </Notice>
      ) : null}
    </div>
  );
}

/** Shared labelled publication field, with an announced and associated validation message. */
export function PublicationInput({
  label,
  issue,
  ...props
}: ComponentProps<typeof Input> & { label: string; issue?: string | null }) {
  const id = useId();
  return (
    <div className="min-w-0">
      <label>
        {label}
        <Input {...props} aria-invalid={!!issue} aria-describedby={issue ? id : undefined} />
      </label>
      {issue ? (
        <p id={id} role="alert" className="text-sm text-ink">
          {issue}
        </p>
      ) : null}
    </div>
  );
}
