'use client';
// S3-17j; US-INB-13; brainstorm §3; invariants 2, 3, 7: quick reply templates, whole spa or per
// branch. Buttons show only from the server flag `canEdit` and the scope choices; the API checks
// every write. Template text is plain text (React escapes it) and never leaves the screen: not in
// toasts, URLs or storage.
import { QUICK_REPLY_BODY_MAX, QUICK_REPLY_TITLE_MAX } from '@spamkt/shared';
import { MessageSquareText } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import type { Me } from '@/lib/auth/use-me';
import {
  quickReplyErrorKey,
  scopeOptions,
  useCreateQuickReply,
  useDeleteQuickReply,
  useQuickReplies,
  useUpdateQuickReply,
} from '@/lib/settings/quick-replies';

type QuickReply = components['schemas']['QuickReplyDto'];
const points = (s: string) => [...s].length;
const AREA =
  'min-h-24 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink placeholder:text-ink-muted pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-2 aria-invalid:border-danger';

export function QuickRepliesPanel({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('settings.quickReplies');
  const list = useQuickReplies();
  const options = scopeOptions(me);
  const items = list.data?.items ?? [];
  const nameOf = (id: string | null) =>
    id === null
      ? t('wholeSpa')
      : (me.branches.find((b) => b.id === id)?.name ?? t('unknownBranch'));
  const groups = [...new Set(items.map((i) => i.branchId))].map((id) => ({
    id,
    items: items.filter((i) => i.branchId === id),
  }));
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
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
          <EmptyState
            as="h3"
            icon={MessageSquareText}
            title={t('title')}
            description={t('empty')}
          />
        ) : null}
        {groups.map((group) => (
          <section key={group.id ?? 'all'} className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-ink-muted">{nameOf(group.id)}</h3>
            <ul className="flex flex-col gap-3">
              {group.items.map((item) => (
                <li key={item.id} className="rounded-control border border-line p-3">
                  <Item item={item} onReload={() => void list.refetch()} />
                </li>
              ))}
            </ul>
          </section>
        ))}
        {options.length === 0 ? (
          <Notice>{t('noScope')}</Notice>
        ) : (
          <AddForm options={options} nameOf={nameOf} />
        )}
      </CardContent>
    </Card>
  );
}

function Counter({ value, max }: Readonly<{ value: string; max: number }>) {
  const t = useTranslations('settings.quickReplies');
  return (
    <span className="text-xs text-ink-muted">{t('count', { count: points(value), max })}</span>
  );
}

const invalid = (title: string, body: string) =>
  !title.trim() ||
  !body.trim() ||
  points(title) > QUICK_REPLY_TITLE_MAX ||
  points(body) > QUICK_REPLY_BODY_MAX;

function Fields({
  title,
  body,
  onTitle,
  onBody,
}: Readonly<{
  title: string;
  body: string;
  onTitle: (v: string) => void;
  onBody: (v: string) => void;
}>) {
  const t = useTranslations('settings.quickReplies');
  const ids = { title: useId(), body: useId(), hint: useId() };
  return (
    <>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.title} className="text-sm font-medium">
          {t('titleLabel')}
        </label>
        <Input id={ids.title} value={title} onChange={(e) => onTitle(e.target.value)} />
        <Counter value={title} max={QUICK_REPLY_TITLE_MAX} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.body} className="text-sm font-medium">
          {t('bodyLabel')}
        </label>
        <textarea
          id={ids.body}
          value={body}
          className={AREA}
          aria-describedby={ids.hint}
          onChange={(e) => onBody(e.target.value)}
        />
        <p id={ids.hint} className="text-sm text-ink-muted">
          {t('variables')}
        </p>
        <Counter value={body} max={QUICK_REPLY_BODY_MAX} />
      </div>
    </>
  );
}

function AddForm({
  options,
  nameOf,
}: Readonly<{
  options: ReturnType<typeof scopeOptions>;
  nameOf: (id: string | null) => string;
}>) {
  const t = useTranslations('settings.quickReplies');
  const errors = useTranslations('settings.quickReplies.errors');
  const { toast } = useToast();
  const create = useCreateQuickReply();
  const scopeId = useId();
  const [scope, setScope] = useState(0);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [bad, setBad] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    if (invalid(title, body)) return setBad(true);
    setBad(false);
    create.mutate(
      { branchId: options[scope]?.branchId ?? null, title, body },
      {
        onSuccess: () => {
          setTitle('');
          setBody('');
          toast({ title: t('saved') });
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
        <label htmlFor={scopeId} className="text-sm font-medium">
          {t('scope')}
        </label>
        <select
          id={scopeId}
          value={scope}
          onChange={(e) => setScope(Number(e.target.value))}
          className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
        >
          {options.map((o, i) => (
            <option key={o.branchId ?? 'all'} value={i}>
              {nameOf(o.branchId)}
            </option>
          ))}
        </select>
      </div>
      <Fields title={title} body={body} onTitle={setTitle} onBody={setBody} />
      {bad ? <FormError id="qr-add-invalid">{errors('invalid')}</FormError> : null}
      {create.isError ? (
        <FormError id="qr-add-error">{errors(quickReplyErrorKey(create.error))}</FormError>
      ) : null}
      <div className="flex justify-end">
        <Button type="submit" aria-disabled={create.isPending}>
          {create.isPending ? t('saving') : t('save')}
        </Button>
      </div>
    </form>
  );
}

function Item({ item, onReload }: Readonly<{ item: QuickReply; onReload: () => void }>) {
  const t = useTranslations('settings.quickReplies');
  const errors = useTranslations('settings.quickReplies.errors');
  const { toast } = useToast();
  const update = useUpdateQuickReply();
  const remove = useDeleteQuickReply();
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [bad, setBad] = useState(false);
  const key = update.isError ? quickReplyErrorKey(update.error) : null;
  const close = () => {
    setEditing(false);
    setBad(false);
    update.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    if (invalid(title, body)) return setBad(true);
    setBad(false);
    const changes = {
      ...(title !== item.title ? { title } : {}),
      ...(body !== item.body ? { body } : {}),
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
  if (editing) {
    return (
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <Fields title={title} body={body} onTitle={setTitle} onBody={setBody} />
        {bad ? <FormError id={`qr-invalid-${item.id}`}>{errors('invalid')}</FormError> : null}
        {key ? <FormError id={`qr-error-${item.id}`}>{errors(key)}</FormError> : null}
        <div className="flex flex-wrap justify-end gap-2">
          {key === 'conflict' || key === 'gone' ? (
            <Button
              variant="outline"
              onClick={() => {
                onReload();
                close();
              }}
            >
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
      <p className="font-medium break-words">{item.title}</p>
      <p className="text-sm whitespace-pre-wrap break-words text-ink-muted">{item.body}</p>
      {item.canEdit ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            aria-label={t('editLabel', { title: item.title })}
            onClick={() => {
              setTitle(item.title);
              setBody(item.body);
              setEditing(true);
            }}
          >
            {t('edit')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-label={t('deleteLabel', { title: item.title })}
            onClick={() => setAsking(true)}
          >
            {t('delete')}
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={asking}
        title={t('deleteTitle')}
        body={t('deleteConfirm')}
        confirmLabel={t('delete')}
        pending={remove.isPending}
        error={remove.isError ? errors(quickReplyErrorKey(remove.error)) : null}
        onConfirm={() =>
          remove.mutate(item.id, {
            onSuccess: () => {
              setAsking(false);
              toast({ title: t('deleted') });
            },
          })
        }
        onClose={() => {
          setAsking(false);
          remove.reset();
        }}
      />
    </div>
  );
}
