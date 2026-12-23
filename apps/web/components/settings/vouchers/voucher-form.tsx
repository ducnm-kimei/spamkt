'use client';
import { voucherCreateSchema, voucherWarnings, type Voucher } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { parseVnd } from '@/lib/billing/mutations';
import {
  useCreateVoucher,
  useUpdateVoucher,
  VOUCHER_KEYS,
  voucherErrorKey,
} from '@/lib/vouchers/queries';

const FIELDS = ['name', 'faceValueVnd', 'salePriceVnd', 'validDays'] as const;
type Field = (typeof FIELDS)[number];

const draftOf = (voucher?: Voucher): Record<Field, string> => ({
  name: voucher?.name ?? '',
  faceValueVnd: voucher ? String(voucher.faceValueVnd) : '',
  salePriceVnd: voucher ? String(voucher.salePriceVnd) : '',
  validDays: voucher?.validDays ? String(voucher.validDays) : '',
});

/** An empty number of days means "never expires"; anything but digits is left invalid. */
const parseDays = (text: string) => {
  const value = text.trim();
  if (value === '') return null;
  return /^\d+$/.test(value) ? Number(value) : NaN;
};

export function VoucherForm({
  voucher,
  onClose,
}: Readonly<{ voucher?: Voucher; onClose: () => void }>) {
  const t = useTranslations('settings.vouchers');
  const common = useTranslations('common');
  const { toast } = useToast();
  const client = useQueryClient();
  const create = useCreateVoucher();
  const update = useUpdateVoucher();
  const [original, setOriginal] = useState(voucher);
  const [draft, setDraft] = useState(() => draftOf(voucher));
  const [invalid, setInvalid] = useState<Partial<Record<Field, boolean>>>({});
  const [error, setError] = useState<unknown>(null);
  const [reloading, setReloading] = useState(false);
  const id = useId();
  const pending = create.isPending || update.isPending || reloading;
  const errorKey = error ? voucherErrorKey(error) : null;
  const face = parseVnd(draft.faceValueVnd);
  const sale = parseVnd(draft.salePriceVnd);
  const warned = face !== null && sale !== null && voucherWarnings(face, sale).length > 0;
  const close = () => {
    if (!pending) onClose();
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setError(null);
    const parsed = voucherCreateSchema.safeParse({
      name: draft.name,
      faceValueVnd: face,
      salePriceVnd: sale,
      validDays: parseDays(draft.validDays),
    });
    if (!parsed.success) {
      const bad = new Set(parsed.error.issues.map((issue) => issue.path[0]));
      setInvalid(Object.fromEntries(FIELDS.map((field) => [field, bad.has(field)])));
      const first = FIELDS.find((field) => bad.has(field));
      document.getElementById(`${id}-${first}`)?.focus();
      return;
    }
    setInvalid({});
    try {
      if (original) {
        await update.mutateAsync({ id: original.id, version: original.version, ...parsed.data });
      } else {
        await create.mutateAsync(parsed.data);
      }
      toast({ title: t('saved') });
      onClose();
    } catch (cause) {
      setError(cause);
    }
  };

  const reload = async () => {
    if (pending) return;
    setReloading(true);
    try {
      await client.refetchQueries({ queryKey: VOUCHER_KEYS.catalog }, { throwOnError: true });
      const latest = client
        .getQueryData<Voucher[]>(VOUCHER_KEYS.catalog)
        ?.find((item) => item.id === original?.id);
      // Gone, or archived meanwhile: nothing left to edit here.
      if (!latest || latest.status !== 'active') {
        onClose();
        return;
      }
      setOriginal(latest);
      setDraft(draftOf(latest));
      setInvalid({});
      setError(null);
    } catch (cause) {
      setError(cause);
    } finally {
      setReloading(false);
    }
  };

  const field = (
    key: Field,
    label: string,
    message: string,
    inputMode: 'text' | 'numeric' = 'numeric',
  ) => (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={`${id}-${key}`} className="text-sm font-medium">
        {label}
      </label>
      <Input
        id={`${id}-${key}`}
        inputMode={inputMode}
        value={draft[key]}
        aria-invalid={!!invalid[key]}
        aria-describedby={invalid[key] ? `${id}-${key}-error` : undefined}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
      />
      {invalid[key] ? <FormError id={`${id}-${key}-error`}>{message}</FormError> : null}
    </div>
  );

  return (
    <Dialog
      open
      title={t(voucher ? 'form.editTitle' : 'form.addTitle')}
      className="max-h-[90dvh] overflow-y-auto"
      dismissOnBackdrop={false}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      footer={
        <>
          <Button variant="outline" disabled={pending} onClick={close}>
            {common('cancel')}
          </Button>
          <Button type="submit" form={`${id}-form`} disabled={pending}>
            {t('form.submit')}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        noValidate
        aria-busy={pending}
        onSubmit={(event) => void submit(event)}
        className="flex min-w-0 flex-col gap-3"
      >
        <fieldset disabled={pending} className="flex min-w-0 flex-col gap-3">
          {field('name', t('form.name'), t('form.nameInvalid'), 'text')}
          {field('faceValueVnd', t('form.faceValue'), t('form.amountInvalid'))}
          {field('salePriceVnd', t('form.salePrice'), t('form.amountInvalid'))}
          {field('validDays', t('form.validDays'), t('form.validDaysInvalid'))}
        </fieldset>
        {warned ? (
          <Notice tone="warning" live>
            {t('priceWarning')}
          </Notice>
        ) : null}
        {errorKey ? (
          <FormError id={`${id}-server-error`}>{t(`errors.${errorKey}`)}</FormError>
        ) : null}
        {errorKey === 'conflict' ? (
          <Button variant="outline" disabled={pending} onClick={() => void reload()}>
            {t('reload')}
          </Button>
        ) : null}
      </form>
    </Dialog>
  );
}
