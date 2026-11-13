'use client';
// S3-18l; US-CUS-03; brainstorm §3.16; invariants 2, 3: custom field definitions of the customer
// profile. Display only: reading needs customer.view and writing needs tenant.settings (the API
// checks every call). Labels are
// plain text (React escapes them) and never leave the screen: not in toasts, URLs or storage.
import {
  CUSTOMER_FIELD_MAX,
  CUSTOMER_FIELD_TYPES,
  CUSTOMER_FIELD_KEY_PATTERN,
  type CustomerFieldType,
} from '@spamkt/shared';
import { ListPlus } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { useCustomerFieldDefs } from '@/lib/customers/queries';
import {
  customerFieldErrorKey,
  fieldKeyFromLabel,
  parseOptions,
  useCreateCustomerField,
  useUpdateCustomerField,
} from '@/lib/settings/customer-fields';

type FieldDef = components['schemas']['CustomerFieldDefDto'];
const points = (s: string) => [...s].length;
const LABEL_MAX = 60;
const AREA =
  'min-h-24 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink placeholder:text-ink-muted pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-2 aria-invalid:border-danger';
const SELECT =
  'h-11 rounded-control border border-line bg-surface-raised px-3 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';

const badLabel = (label: string) => label.trim() === '' || points(label.trim()) > LABEL_MAX;
const badOptions = (options: string[]) =>
  options.length === 0 || options.some((o) => points(o) > LABEL_MAX);

export function CustomerFieldsPanel() {
  const t = useTranslations('settings.customerFields');
  const errors = useTranslations('settings.customerFields.errors');
  const list = useCustomerFieldDefs(true);
  const items = list.data ?? [];
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle as="h2">{t('title')}</CardTitle>
        {list.data ? (
          <span className="text-sm text-ink-muted">
            {t('count', { count: items.length, max: CUSTOMER_FIELD_MAX })}
          </span>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {list.isPending ? (
          <div role="status" aria-label={t('loading')}>
            <Skeleton className="h-32" />
          </div>
        ) : null}
        {list.isError ? (
          <Notice tone="danger" live>
            <div className="flex flex-col items-start gap-2">
              <p>{t('loadError')}</p>
              <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                {t('retry')}
              </Button>
            </div>
          </Notice>
        ) : null}
        {list.data && items.length === 0 ? (
          <EmptyState as="h3" icon={ListPlus} title={t('title')} description={t('empty')} />
        ) : null}
        {items.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {items.map((item) => (
              <li key={item.id} className="rounded-control border border-line p-3">
                <Item item={item} onReload={() => void list.refetch()} />
              </li>
            ))}
          </ul>
        ) : null}
        {list.data && items.length >= CUSTOMER_FIELD_MAX ? (
          <Notice>{errors('FIELD_LIMIT_REACHED', { max: CUSTOMER_FIELD_MAX })}</Notice>
        ) : null}
        {list.data && items.length < CUSTOMER_FIELD_MAX ? (
          <AddForm nextOrder={Math.max(-1, ...items.map((i) => i.sortOrder)) + 1} />
        ) : null}
      </CardContent>
    </Card>
  );
}

function TypeBadge({ type }: Readonly<{ type: CustomerFieldType }>) {
  const t = useTranslations('settings.customerFields.types');
  return <Badge tone="brand">{t(type)}</Badge>;
}

function Item({ item, onReload }: Readonly<{ item: FieldDef; onReload: () => void }>) {
  const t = useTranslations('settings.customerFields');
  const errors = useTranslations('settings.customerFields.errors');
  const { toast } = useToast();
  const update = useUpdateCustomerField();
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(item.label);
  const [optionsText, setOptionsText] = useState((item.options ?? []).join('\n'));
  const [order, setOrder] = useState(String(item.sortOrder));
  const [bad, setBad] = useState(false);
  const ids = { label: useId(), options: useId(), order: useId() };
  const key = update.isError ? customerFieldErrorKey(update.error) : null;
  const conflict = key === 'VERSION_CONFLICT';
  const close = () => {
    setEditing(false);
    setBad(false);
    update.reset();
  };
  const open = () => {
    update.reset();
    setLabel(item.label);
    setOptionsText((item.options ?? []).join('\n'));
    setOrder(String(item.sortOrder));
    setEditing(true);
  };
  const reload = () => {
    onReload();
    close();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    const options = parseOptions(optionsText);
    const sortOrder = Number(order);
    if (
      badLabel(label) ||
      (item.type === 'select' && badOptions(options)) ||
      !Number.isInteger(sortOrder) ||
      sortOrder < 0 ||
      sortOrder > 1000
    ) {
      return setBad(true);
    }
    setBad(false);
    const changes = {
      ...(label.trim() !== item.label ? { label: label.trim() } : {}),
      ...(item.type === 'select' && options.join('\n') !== (item.options ?? []).join('\n')
        ? { options }
        : {}),
      ...(sortOrder !== item.sortOrder ? { sortOrder } : {}),
    };
    if (Object.keys(changes).length === 0) return close();
    update.mutate(
      { id: item.id, version: item.version, ...changes },
      {
        onSuccess: () => {
          close();
          toast({ title: t('saved') });
        },
      },
    );
  };
  const toggle = () =>
    update.mutate(
      { id: item.id, version: item.version, archived: !item.archived },
      { onSuccess: () => toast({ title: t('saved') }) },
    );
  if (editing) {
    return (
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.label} className="text-sm font-medium">
            {t('editLabelField')}
          </label>
          <Input id={ids.label} value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        {item.type === 'select' ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.options} className="text-sm font-medium">
              {t('optionsField')}
            </label>
            <textarea
              id={ids.options}
              value={optionsText}
              className={AREA}
              onChange={(e) => setOptionsText(e.target.value)}
            />
          </div>
        ) : null}
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.order} className="text-sm font-medium">
            {t('orderField')}
          </label>
          <Input
            id={ids.order}
            type="number"
            inputMode="numeric"
            min={0}
            max={1000}
            value={order}
            onChange={(e) => setOrder(e.target.value)}
          />
        </div>
        {bad ? <FormError id={`cf-invalid-${item.id}`}>{errors('invalid')}</FormError> : null}
        {key ? (
          <FormError id={`cf-error-${item.id}`}>
            {errors(key, { max: CUSTOMER_FIELD_MAX })}
          </FormError>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          {conflict ? (
            <Button variant="outline" onClick={reload}>
              {t('reload')}
            </Button>
          ) : null}
          <Button variant="outline" onClick={close}>
            {t('cancel')}
          </Button>
          <Button type="submit" aria-disabled={update.isPending}>
            {update.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium break-words">{item.label}</p>
        <TypeBadge type={item.type} />
        {item.archived ? <Badge>{t('archived')}</Badge> : null}
      </div>
      {item.options && item.options.length > 0 ? (
        <p className="text-sm break-words text-ink-muted">{item.options.join(', ')}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={t('editLabel', { label: item.label })}
          onClick={open}
        >
          {t('edit')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          aria-label={
            item.archived
              ? t('restoreLabel', { label: item.label })
              : t('archiveLabel', { label: item.label })
          }
          aria-disabled={update.isPending}
          onClick={() => {
            if (!update.isPending) toggle();
          }}
        >
          {item.archived ? t('restore') : t('archive')}
        </Button>
      </div>
      {key ? (
        <div className="flex flex-wrap items-center gap-2">
          <FormError id={`cf-error-${item.id}`}>
            {errors(key, { max: CUSTOMER_FIELD_MAX })}
          </FormError>
          {conflict ? (
            <Button variant="outline" size="sm" onClick={reload}>
              {t('reload')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function AddForm({ nextOrder }: Readonly<{ nextOrder: number }>) {
  const t = useTranslations('settings.customerFields');
  const errors = useTranslations('settings.customerFields.errors');
  const types = useTranslations('settings.customerFields.types');
  const { toast } = useToast();
  const create = useCreateCustomerField();
  const ids = { label: useId(), key: useId(), hint: useId(), type: useId(), options: useId() };
  const [label, setLabel] = useState('');
  const [typedKey, setTypedKey] = useState<string | null>(null);
  const [type, setType] = useState<CustomerFieldType>('text');
  const [optionsText, setOptionsText] = useState('');
  const [bad, setBad] = useState(false);
  const key = typedKey ?? fieldKeyFromLabel(label);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    const options = parseOptions(optionsText);
    if (
      badLabel(label) ||
      !CUSTOMER_FIELD_KEY_PATTERN.test(key) ||
      (type === 'select' && badOptions(options))
    ) {
      return setBad(true);
    }
    setBad(false);
    create.mutate(
      {
        key,
        label: label.trim(),
        type,
        sortOrder: Math.min(nextOrder, 1000),
        ...(type === 'select' ? { options } : {}),
      },
      {
        onSuccess: () => {
          setLabel('');
          setTypedKey(null);
          setType('text');
          setOptionsText('');
          toast({ title: t('added') });
        },
      },
    );
  };
  return (
    <form
      aria-label={t('add')}
      onSubmit={submit}
      noValidate
      className="flex flex-col gap-3 border-t border-line pt-4"
    >
      <h3 className="text-base font-semibold">{t('add')}</h3>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.label} className="text-sm font-medium">
          {t('labelField')}
        </label>
        <Input id={ids.label} value={label} onChange={(e) => setLabel(e.target.value)} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.key} className="text-sm font-medium">
          {t('keyField')}
        </label>
        <Input
          id={ids.key}
          value={key}
          aria-describedby={ids.hint}
          onChange={(e) => setTypedKey(e.target.value)}
        />
        <p id={ids.hint} className="text-sm text-ink-muted">
          {t('keyHint')}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.type} className="text-sm font-medium">
          {t('typeField')}
        </label>
        <select
          id={ids.type}
          value={type}
          onChange={(e) => setType(e.target.value as CustomerFieldType)}
          className={SELECT}
        >
          {CUSTOMER_FIELD_TYPES.map((value) => (
            <option key={value} value={value}>
              {types(value)}
            </option>
          ))}
        </select>
      </div>
      {type === 'select' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.options} className="text-sm font-medium">
            {t('optionsField')}
          </label>
          <textarea
            id={ids.options}
            value={optionsText}
            className={AREA}
            onChange={(e) => setOptionsText(e.target.value)}
          />
        </div>
      ) : null}
      {bad ? <FormError id="cf-add-invalid">{errors('invalid')}</FormError> : null}
      {create.isError ? (
        <FormError id="cf-add-error">
          {errors(customerFieldErrorKey(create.error), { max: CUSTOMER_FIELD_MAX })}
        </FormError>
      ) : null}
      <div className="flex justify-end">
        <Button type="submit" aria-disabled={create.isPending}>
          {create.isPending ? t('adding') : t('add')}
        </Button>
      </div>
    </form>
  );
}
