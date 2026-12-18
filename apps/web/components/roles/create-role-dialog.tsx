'use client';
// Create a role, empty or cloned from another (the owner role cannot be cloned: the API answers
// SYSTEM_ROLE_IMMUTABLE and the list does not offer it). A clone copies the source's grants on the
// server, so nothing about permissions travels from here; the editor opens next.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { roleErrorKey } from '@/lib/roles/errors';
import { ROLES_KEY } from '@/lib/roles/keys';

type Summary = components['schemas']['RoleSummaryDto'];

export function CreateRoleDialog({
  open,
  source,
  clonable,
  onClose,
}: Readonly<{
  open: boolean;
  /** The role to clone; null: the dialog lets the user pick one (or none). */
  source: Summary | null;
  clonable: readonly Summary[];
  onClose: () => void;
}>) {
  const t = useTranslations('roles');
  const errors = useTranslations('roles.errors');
  const session = useAuthSession();
  const client = useQueryClient();
  const router = useRouter();
  const ids = { name: useId(), base: useId() };
  const [name, setName] = useState(source ? t('dialog.copyName', { name: source.name }) : '');
  const [base, setBase] = useState(source?.id ?? '');
  const [missing, setMissing] = useState(false);

  const create = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await session.api().POST('/roles', {
        body: base ? { name: name.trim(), basedOnRoleId: base } : { name: name.trim(), grants: [] },
      });
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: (role) => {
      void client.invalidateQueries({ queryKey: ROLES_KEY });
      onClose();
      router.push(`/vai-tro/${role.id}`);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    if (!name.trim()) return setMissing(true);
    setMissing(false);
    create.mutate();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={source ? t('dialog.cloneTitle', { name: source.name }) : t('dialog.createTitle')}
      dismissOnBackdrop={false}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.name} className="text-sm font-medium">
            {t('dialog.name')}
          </label>
          <Input
            id={ids.name}
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {source ? null : (
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.base} className="text-sm font-medium">
              {t('dialog.base')}
            </label>
            <select
              id={ids.base}
              value={base}
              onChange={(e) => setBase(e.target.value)}
              className="h-10 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm"
            >
              <option value="">{t('dialog.none')}</option>
              {clonable.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {missing ? <FormError id="role-missing">{t('dialog.required')}</FormError> : null}
        {create.isError ? (
          <FormError id="role-error">{errors(roleErrorKey(create.error))}</FormError>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t('dialog.cancel')}
          </Button>
          <Button type="submit" aria-disabled={create.isPending}>
            {create.isPending ? t('dialog.submitting') : t('dialog.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
