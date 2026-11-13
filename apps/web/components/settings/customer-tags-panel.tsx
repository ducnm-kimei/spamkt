'use client';
// S3-18m; US-CUS-03; brainstorm §3.16; invariants 2, 3: the customer tag catalogue. Display only:
// reading needs customer.view and writing needs tenant.settings (the API checks every call).
// Names are plain text (React escapes them) and never leave the screen.
import { CUSTOMER_TAG_COLORS, CUSTOMER_TAG_MAX } from '@spamkt/shared';
import { Tag } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { toneOf } from '@/components/inbox/customer-tags-editor';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import {
  customerTagErrorKey,
  useCreateCustomerTag,
  useCustomerTagCatalog,
  useUpdateCustomerTag,
} from '@/lib/settings/customer-tags';

type TagDef = components['schemas']['CustomerTagDefDto'];
type Color = (typeof CUSTOMER_TAG_COLORS)[number];
const NAME_MAX = 40;
const badName = (name: string) => {
  const n = [...name.trim()].length;
  return n < 1 || n > NAME_MAX;
};
const SELECT =
  'h-11 rounded-control border border-line bg-surface-raised px-3 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';

function ColorSelect({
  id,
  value,
  onChange,
}: Readonly<{ id: string; value: Color; onChange: (color: Color) => void }>) {
  const t = useTranslations('settings.customerTags.colors');
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value as Color)}
      className={SELECT}
    >
      {CUSTOMER_TAG_COLORS.map((c) => (
        <option key={c} value={c}>
          {t(c)}
        </option>
      ))}
    </select>
  );
}

export function CustomerTagsPanel() {
  const t = useTranslations('settings.customerTags');
  const errors = useTranslations('settings.customerTags.errors');
  const list = useCustomerTagCatalog(true);
  const items = list.data ?? [];
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle as="h2">{t('title')}</CardTitle>
        {list.data ? (
          <span className="text-sm text-ink-muted">
            {t('count', { count: items.length, max: CUSTOMER_TAG_MAX })}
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
          <EmptyState as="h3" icon={Tag} title={t('title')} description={t('empty')} />
        ) : null}
        {items.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {items.map((item) => (
              <li key={item.id} className="rounded-control border border-line p-3">
                <Item item={item} />
              </li>
            ))}
          </ul>
        ) : null}
        {list.data && items.length >= CUSTOMER_TAG_MAX ? (
          <Notice>{errors('TAG_LIMIT_REACHED', { max: CUSTOMER_TAG_MAX })}</Notice>
        ) : null}
        {list.data && items.length < CUSTOMER_TAG_MAX ? <AddForm /> : null}
      </CardContent>
    </Card>
  );
}

function Item({ item }: Readonly<{ item: TagDef }>) {
  const t = useTranslations('settings.customerTags');
  const errors = useTranslations('settings.customerTags.errors');
  const { toast } = useToast();
  const update = useUpdateCustomerTag();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(item.name);
  const [color, setColor] = useState<Color>(item.color);
  const [bad, setBad] = useState(false);
  const ids = { name: useId(), color: useId() };
  const key = update.isError ? customerTagErrorKey(update.error) : null;
  const close = () => {
    setEditing(false);
    setBad(false);
    update.reset();
  };
  const open = () => {
    update.reset();
    setName(item.name);
    setColor(item.color);
    setEditing(true);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    if (badName(name)) return setBad(true);
    setBad(false);
    const changes = {
      ...(name.trim() !== item.name ? { name: name.trim() } : {}),
      ...(color !== item.color ? { color } : {}),
    };
    if (Object.keys(changes).length === 0) return close();
    update.mutate(
      { id: item.id, ...changes },
      {
        onSuccess: () => {
          close();
          toast({ title: t('saved') });
        },
      },
    );
  };
  const toggle = () => {
    if (update.isPending) return;
    update.mutate(
      { id: item.id, archived: !item.archived },
      { onSuccess: () => toast({ title: t('saved') }) },
    );
  };
  if (editing) {
    return (
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.name} className="text-sm font-medium">
            {t('editNameField')}
          </label>
          <Input id={ids.name} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.color} className="text-sm font-medium">
            {t('colorField')}
          </label>
          <ColorSelect id={ids.color} value={color} onChange={setColor} />
        </div>
        {bad ? <FormError id={`ct-invalid-${item.id}`}>{errors('invalid')}</FormError> : null}
        {key ? (
          <FormError id={`ct-error-${item.id}`}>{errors(key, { max: CUSTOMER_TAG_MAX })}</FormError>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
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
        <Badge tone={toneOf(item.color)}>{item.name}</Badge>
        {item.archived ? <Badge>{t('archived')}</Badge> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={t('editLabel', { name: item.name })}
          onClick={open}
        >
          {t('edit')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          aria-label={
            item.archived
              ? t('restoreLabel', { name: item.name })
              : t('archiveLabel', { name: item.name })
          }
          aria-disabled={update.isPending}
          onClick={toggle}
        >
          {item.archived ? t('restore') : t('archive')}
        </Button>
      </div>
      {key ? (
        <FormError id={`ct-error-${item.id}`}>{errors(key, { max: CUSTOMER_TAG_MAX })}</FormError>
      ) : null}
    </div>
  );
}

function AddForm() {
  const t = useTranslations('settings.customerTags');
  const errors = useTranslations('settings.customerTags.errors');
  const { toast } = useToast();
  const create = useCreateCustomerTag();
  const ids = { name: useId(), color: useId() };
  const [name, setName] = useState('');
  const [color, setColor] = useState<Color>(CUSTOMER_TAG_COLORS[0]);
  const [bad, setBad] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    if (badName(name)) return setBad(true);
    setBad(false);
    create.mutate(
      { name: name.trim(), color },
      {
        onSuccess: () => {
          setName('');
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
        <label htmlFor={ids.name} className="text-sm font-medium">
          {t('nameField')}
        </label>
        <Input id={ids.name} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.color} className="text-sm font-medium">
          {t('colorField')}
        </label>
        <ColorSelect id={ids.color} value={color} onChange={setColor} />
      </div>
      {bad ? <FormError id="ct-add-invalid">{errors('invalid')}</FormError> : null}
      {create.isError ? (
        <FormError id="ct-add-error">
          {errors(customerTagErrorKey(create.error), { max: CUSTOMER_TAG_MAX })}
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
