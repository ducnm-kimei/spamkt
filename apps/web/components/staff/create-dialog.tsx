'use client';
// "Thêm nhân viên": name, phone and/or email, and one or more branch-role pairs. On success the
// dialog turns into the one-time activation link; closing it discards the link (it cannot be shown
// again, a new one is issued from the staff page). Phone and email are sent as typed; the API
// normalises them.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { assignableBranches, CHAIN_WIDE, type RoleOption } from '@/lib/staff/assignable';
import { staffErrorKey } from '@/lib/staff/errors';
import { LinkReveal } from './link-reveal';

interface Row {
  branch: string;
  role: string;
}
const EMPTY_ROW: Row = { branch: '', role: '' };

const SELECT_CLASS =
  'h-10 min-w-0 flex-1 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

export function CreateStaffDialog({
  me,
  roles,
  open,
  onOpenChange,
}: Readonly<{
  me: Me;
  roles: readonly RoleOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('staff');
  const session = useAuthSession();
  const client = useQueryClient();
  const ids = { name: useId(), phone: useId(), email: useId(), error: useId() };
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [rows, setRows] = useState<Row[]>([EMPTY_ROW]);
  const [problem, setProblem] = useState<'required' | ReturnType<typeof staffErrorKey> | null>(
    null,
  );

  const create = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await session.api().POST('/users', {
        body: {
          fullName: name.trim(),
          ...(phone.trim() ? { phone: phone.trim() } : {}),
          ...(email.trim() ? { email: email.trim() } : {}),
          assignments: rows.map((r) => ({
            branchId: r.branch === CHAIN_WIDE ? null : r.branch,
            roleId: r.role,
          })),
        },
      });
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: () => void client.invalidateQueries({ queryKey: ['staff'] }),
    onError: (error) => setProblem(staffErrorKey(error)),
  });

  const close = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      // Drop everything typed and the link with it.
      setName('');
      setPhone('');
      setEmail('');
      setRows([EMPTY_ROW]);
      setProblem(null);
      create.reset();
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    const complete = rows.every((r) => r.branch !== '' && r.role !== '');
    if (!name.trim() || (!phone.trim() && !email.trim()) || !complete)
      return setProblem('required');
    setProblem(null);
    create.mutate();
  };

  const setRow = (index: number, patch: Partial<Row>) =>
    setRows((current) => current.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const branches = assignableBranches(me);
  const taken = new Set(rows.map((r) => r.branch));

  return (
    <Dialog open={open} onOpenChange={close} title={t('create.title')} dismissOnBackdrop={false}>
      {create.data ? (
        <div className="flex flex-col gap-3">
          <p role="status" className="text-sm">
            {t('create.created', { name: create.data.user.fullName })}
          </p>
          <LinkReveal
            link={create.data.activation.link}
            expiresAt={create.data.activation.expiresAt}
          />
          <div className="flex justify-end">
            <Button onClick={() => close(false)}>{t('create.done')}</Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} noValidate className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.name} className="text-sm font-medium">
              {t('create.name')}
            </label>
            <Input
              id={ids.name}
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="off"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.phone} className="text-sm font-medium">
              {t('create.phone')}
            </label>
            <Input
              id={ids.phone}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              inputMode="tel"
              autoComplete="off"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.email} className="text-sm font-medium">
              {t('create.email')}
            </label>
            <Input
              id={ids.email}
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="off"
              aria-describedby={`${ids.email}-hint`}
            />
            <p id={`${ids.email}-hint`} className="text-sm text-ink-muted">
              {t('create.contactHint')}
            </p>
          </div>
          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">{t('create.assignments')}</legend>
            {rows.map((row, index) => (
              <div key={index} className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={`${t('create.branch')} ${index + 1}`}
                  value={row.branch}
                  onChange={(e) => setRow(index, { branch: e.target.value })}
                  className={SELECT_CLASS}
                >
                  <option value="">{t('create.pickBranch')}</option>
                  {branches.map((b) => (
                    <option
                      key={b.value}
                      value={b.value}
                      disabled={taken.has(b.value) && row.branch !== b.value}
                    >
                      {b.name ?? t('membership.chain')}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={`${t('create.role')} ${index + 1}`}
                  value={row.role}
                  onChange={(e) => setRow(index, { role: e.target.value })}
                  className={SELECT_CLASS}
                >
                  <option value="">{t('create.pickRole')}</option>
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
                {rows.length > 1 ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t('create.removeRow', { n: index + 1 })}
                    onClick={() => setRows((c) => c.filter((_, i) => i !== index))}
                  >
                    <span aria-hidden="true">×</span>
                  </Button>
                ) : null}
              </div>
            ))}
            {rows.length < branches.length ? (
              <Button
                variant="link"
                size="sm"
                className="self-start px-0"
                onClick={() => setRows((c) => [...c, EMPTY_ROW])}
              >
                {t('create.addRow')}
              </Button>
            ) : null}
          </fieldset>
          {problem ? (
            <FormError id={ids.error}>
              {problem === 'required' ? t('create.required') : t(`errors.${problem}`)}
            </FormError>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => close(false)}>
              {t('create.cancel')}
            </Button>
            <Button type="submit" aria-disabled={create.isPending}>
              {create.isPending ? t('create.submitting') : t('create.submit')}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
