'use client';
// Role per branch of one staff member (US-TEN-11): PUT /users/{id}/branch-roles replaces the set the
// caller may see. The pickers only offer what the caller could grant (lib/staff/assignable.ts); the
// server decides (ROLE_ESCALATION, LAST_OWNER, OWNER_ROLE_CHAIN_WIDE_ONLY) and a refusal keeps the
// edits on screen.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { assignableBranches, CHAIN_WIDE, type RoleOption } from '@/lib/staff/assignable';
import { staffErrorKey } from '@/lib/staff/errors';

type Staff = components['schemas']['StaffDto'];
interface Row {
  branch: string;
  role: string;
}

const SELECT =
  'h-10 min-w-0 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

const rowsOf = (staff: Staff): Row[] =>
  staff.memberships.map((m) => ({ branch: m.branch?.id ?? CHAIN_WIDE, role: m.role.id }));

export function BranchRoles({
  me,
  staff,
  roles,
}: Readonly<{ me: Me; staff: Staff; roles: readonly RoleOption[] }>) {
  const t = useTranslations('staff');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const [rows, setRows] = useState<Row[]>(() => rowsOf(staff));
  const [error, setError] = useState<ReturnType<typeof staffErrorKey> | 'needOne' | null>(null);

  // Branches the caller can assign, plus those already on the member (shown even if not assignable).
  const known = new Map<string, string | null>();
  for (const b of assignableBranches(me)) known.set(b.value, b.name);
  for (const m of staff.memberships) known.set(m.branch?.id ?? CHAIN_WIDE, m.branch?.name ?? null);
  const roleList = new Map(roles.map((r) => [r.id, r.name]));
  for (const m of staff.memberships) roleList.set(m.role.id, m.role.name);

  const save = useMutation({
    mutationFn: async () => {
      const {
        data,
        error: problem,
        response,
      } = await session.api().PUT('/users/{id}/branch-roles', {
        params: { path: { id: staff.id } },
        body: {
          assignments: rows.map((r) => ({
            branchId: r.branch === CHAIN_WIDE ? null : r.branch,
            roleId: r.role,
          })),
        },
      });
      if (!response.ok || !data) throw ApiError.fromResponse(response, problem);
      return data;
    },
    onSuccess: (data) => {
      client.setQueryData(['staff', 'detail', staff.id], data);
      void client.invalidateQueries({ queryKey: ['staff', 'list'] });
      setRows(rowsOf(data));
      setError(null);
      toast({ title: t('detail.roles.saved') });
    },
    onError: (e) => setError(staffErrorKey(e)),
  });

  const initial = JSON.stringify(rowsOf(staff));
  const dirty = JSON.stringify(rows) !== initial;
  const used = new Set(rows.map((r) => r.branch));
  const free = [...known.keys()].filter((k) => !used.has(k));
  const setRow = (i: number, patch: Partial<Row>) =>
    setRows((c) => c.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const submit = () => {
    // Never send an empty or half-filled set: PUT replaces everything (an owner would lose it all).
    if (rows.length === 0 || rows.some((r) => !r.branch || !r.role)) return setError('needOne');
    setError(null);
    save.mutate();
  };
  const label = (value: string) => known.get(value) ?? t('membership.chain');

  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2">
        {rows.map((row, i) => (
          <li key={row.branch || `new-${i}`} className="flex flex-wrap items-center gap-2">
            {row.branch ? (
              <span className="min-w-32 text-sm font-medium">{label(row.branch)}</span>
            ) : (
              <select
                aria-label={`${t('detail.roles.branch')} ${i + 1}`}
                value=""
                onChange={(e) => setRow(i, { branch: e.target.value })}
                className={SELECT}
              >
                <option value="">{t('detail.roles.pickBranch')}</option>
                {free.map((v) => (
                  <option key={v} value={v}>
                    {label(v)}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label={`${t('detail.roles.role')} ${row.branch ? label(row.branch) : i + 1}`}
              value={row.role}
              onChange={(e) => setRow(i, { role: e.target.value })}
              className={SELECT}
            >
              <option value="">{t('detail.roles.pickRole')}</option>
              {[...roleList].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('detail.roles.removeLabel', {
                branch: row.branch ? label(row.branch) : i + 1,
              })}
              onClick={() => setRows((c) => c.filter((_, j) => j !== i))}
            >
              {t('detail.roles.remove')}
            </Button>
          </li>
        ))}
      </ul>
      {staff.hasHiddenMemberships ? (
        <p className="text-sm text-ink-muted">{t('detail.roles.hidden')}</p>
      ) : null}
      {free.length > 0 && !rows.some((r) => !r.branch) ? (
        <Button
          variant="link"
          size="sm"
          className="self-start px-0"
          onClick={() => setRows((c) => [...c, { branch: '', role: '' }])}
        >
          {t('detail.roles.add')}
        </Button>
      ) : null}
      {error ? (
        <FormError id="roles-error">
          {error === 'needOne' ? t('detail.roles.needOne') : t(`errors.${error}`)}
        </FormError>
      ) : null}
      <div className="flex gap-2">
        <Button
          variant="outline"
          aria-disabled={!dirty}
          onClick={() => dirty && (setRows(rowsOf(staff)), setError(null))}
        >
          {t('detail.roles.reset')}
        </Button>
        <Button aria-disabled={!dirty || save.isPending} onClick={() => dirty && submit()}>
          {save.isPending ? t('detail.roles.saving') : t('detail.roles.save')}
        </Button>
      </div>
    </div>
  );
}
