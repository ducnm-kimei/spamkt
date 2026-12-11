'use client';
// The permission matrix of a custom role (US-TEN-14, 15, 17). One radio group per permission
// (none / own / assigned / branch / all). A cell the caller could not grant is disabled, computed
// with canGrantRole from packages/shared (the function the API enforces) one cell at a time
// (partial: whole-role rules are not per cell); that only saves clicks: the API still answers
// ROLE_ESCALATION, and 422 INVALID_GRANT for a whole-role rule such as chat.send wider than
// chat.view. Sensitive permissions sit apart and need a second confirm.
// A refused save (ROLE_ESCALATION, VERSION_CONFLICT, name taken) keeps every selection on screen.
import {
  canGrantRole,
  PERMISSION_SCOPES,
  type EffectivePermissions,
  type Permission,
  type PermissionCatalogueEntry,
  type PermissionScope,
} from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import type { AppMessages } from '@/lib/i18n';
import { catalogueByModule } from '@/lib/roles/catalogue';
import { roleErrorKey } from '@/lib/roles/errors';
import { ROLES_KEY, roleKey } from '@/lib/roles/keys';
import { cn } from '@/lib/utils';

type Role = components['schemas']['RoleDto'];
type Choice = PermissionScope | 'none';
type Selection = Partial<Record<Permission, PermissionScope>>;

const COLUMNS: readonly Choice[] = ['none', ...PERMISSION_SCOPES];
// The look of a Card, kept on the <section> so each module stays a named region.
const SECTION_CLASS =
  'overflow-x-auto rounded-card border bg-surface-raised p-[22px] shadow-card phone:p-[18px]';

const initialSelection = (role: Role): Selection =>
  Object.fromEntries(role.grants.map((g) => [g.permission, g.scope]));

const sameSelection = (a: Selection, b: Selection) =>
  JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sorted = (s: Selection) => Object.entries(s).sort(([x], [y]) => x.localeCompare(y));

export function RoleEditor({
  role,
  me,
  onReload,
}: Readonly<{ role: Role; me: Me; onReload: () => void }>) {
  const e = useTranslations('roles.editor');
  const errors = useTranslations('roles.errors');
  const root = useTranslations();
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const nameId = useId();
  const [name, setName] = useState(role.name);
  const [selection, setSelection] = useState<Selection>(() => initialSelection(role));
  const [pending, setPending] = useState<{ permission: Permission; scope: PermissionScope } | null>(
    null,
  );
  const [problem, setProblem] = useState<ReturnType<typeof roleErrorKey> | 'needName' | null>(null);

  // What the caller could grant depends only on /me: computed once per /me, not on every keystroke
  // of the name field (the matrix has ~130 cells).
  const grantableCells = useMemo(() => {
    const actor = me as unknown as EffectivePermissions;
    const cells = new Set<string>();
    for (const { entries } of catalogueByModule()) {
      for (const entry of entries) {
        for (const scope of entry.scopes) {
          const verdict = canGrantRole(actor, {
            current: null,
            next: [{ permission: entry.permission, scope }],
            locations: [],
            partial: true, // one cell: chat.send within chat.view is the API's whole-role check
          });
          if (verdict.ok) cells.add(`${entry.permission}:${scope}`);
        }
      }
    }
    return cells;
  }, [me]);
  const grantable = (permission: Permission, scope: PermissionScope) =>
    grantableCells.has(`${permission}:${scope}`);

  const save = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await session.api().PATCH('/roles/{id}', {
        params: { path: { id: role.id } },
        body: {
          version: role.version,
          name: name.trim(),
          grants: Object.entries(selection).map(([permission, scope]) => ({
            permission: permission as Permission,
            scope: scope!,
          })),
        },
      });
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: (data) => {
      client.setQueryData(roleKey(role.id), data);
      void client.invalidateQueries({ queryKey: ROLES_KEY });
      toast({ title: e('saved') });
    },
    onError: (error) => setProblem(roleErrorKey(error)),
  });

  const choose = (entry: PermissionCatalogueEntry, choice: Choice) => {
    setProblem(null);
    if (choice === 'none') {
      setSelection((s) => {
        const next = { ...s };
        delete next[entry.permission];
        return next;
      });
    } else if (entry.sensitive) {
      setPending({ permission: entry.permission, scope: choice });
    } else {
      setSelection((s) => ({ ...s, [entry.permission]: choice }));
    }
  };

  const dirty = name.trim() !== role.name || !sameSelection(selection, initialSelection(role));
  const submit = () => {
    if (!name.trim()) return setProblem('needName');
    setProblem(null);
    save.mutate();
  };

  const { plain, sensitive } = useMemo(() => {
    const groups = catalogueByModule();
    return {
      plain: groups
        .map((g) => ({ module: g.module, entries: g.entries.filter((x) => !x.sensitive) }))
        .filter((g) => g.entries.length > 0),
      sensitive: groups.flatMap((g) => g.entries.filter((x) => x.sensitive)),
    };
  }, []);

  const row = (entry: PermissionCatalogueEntry) => {
    const label = root(`perm.${entry.permission}`);
    const locked = entry.systemOnly || entry.phase === 2;
    const current: Choice = selection[entry.permission] ?? 'none';
    return (
      <tr key={entry.permission} className="border-b border-line last:border-0">
        <th scope="row" className="py-2 pr-3 text-left font-normal">
          {label} <code className="text-xs text-ink-muted">{entry.permission}</code>
          {entry.systemOnly ? (
            <span className="block text-xs text-ink-muted">{e('systemOnly')}</span>
          ) : null}
          {entry.phase === 2 ? (
            <span className="block text-xs text-ink-muted">{e('phase2')}</span>
          ) : null}
        </th>
        {COLUMNS.map((choice) => {
          const supported =
            choice === 'none' || (entry.scopes as readonly string[]).includes(choice);
          const allowed = choice === 'none' || (supported && grantable(entry.permission, choice));
          const checked = current === choice;
          return (
            <td key={choice} className="px-2 py-2 text-center">
              {!supported || locked ? (
                <span aria-hidden="true" title={e('unsupported')} className="text-ink-muted">
                  –
                </span>
              ) : (
                <input
                  type="radio"
                  name={entry.permission}
                  checked={checked}
                  disabled={!allowed && !checked}
                  title={allowed ? undefined : e('blocked')}
                  aria-label={`${label}: ${root(`scope.${choice}`)}`}
                  onChange={() => choose(entry, choice)}
                  className="size-4 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-40"
                />
              )}
            </td>
          );
        })}
      </tr>
    );
  };

  const header = (
    <thead>
      <tr className="border-b border-line">
        <th scope="col" className="bg-surface py-2 pl-2 text-left font-medium text-ink-muted">
          {e('permission')}
        </th>
        {COLUMNS.map((c) => (
          <th
            key={c}
            scope="col"
            className="bg-surface px-2 py-2 text-center font-medium text-ink-muted"
          >
            {root(`scope.${c as keyof AppMessages['scope']}`)}
          </th>
        ))}
      </tr>
    </thead>
  );

  return (
    <div className="flex flex-col gap-4">
      <Notice>{e('notice')}</Notice>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={nameId} className="text-sm font-medium">
            {e('name')}
          </label>
          <Input
            id={nameId}
            value={name}
            maxLength={120}
            onChange={(ev) => setName(ev.target.value)}
            className="w-72"
          />
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            aria-disabled={!dirty}
            onClick={() => {
              setName(role.name);
              setSelection(initialSelection(role));
              setProblem(null);
            }}
          >
            {e('cancel')}
          </Button>
          <Button aria-disabled={!dirty || save.isPending} onClick={submit}>
            {save.isPending ? e('saving') : e('save')}
          </Button>
        </div>
      </div>
      {problem ? (
        <div className="flex flex-wrap items-center gap-3">
          <FormError id="role-save-error">
            {problem === 'needName' ? e('needName') : errors(problem)}
          </FormError>
          {problem === 'conflict' ? (
            <Button variant="outline" size="sm" onClick={onReload}>
              {e('reload')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <h1 className="sr-only">{role.name}</h1>
      <div className="flex flex-col gap-4" role="group" aria-label={e('matrix')}>
        {plain.map(({ module, entries }) => {
          const label = root(`permModule.${module as keyof AppMessages['permModule']}`);
          return (
            <section key={module} aria-label={label} className={cn(SECTION_CLASS, 'border-line')}>
              <h2 className="mb-2 text-base font-semibold">{label}</h2>
              <table className="w-full text-sm">
                {header}
                <tbody>{entries.map(row)}</tbody>
              </table>
            </section>
          );
        })}
        <section aria-label={e('sensitiveTitle')} className={cn(SECTION_CLASS, 'border-danger/40')}>
          <h2 className="text-base font-semibold">{e('sensitiveTitle')}</h2>
          <p className="mb-2 text-sm text-ink-muted">{e('sensitiveHint')}</p>
          <table className="w-full text-sm">
            {header}
            <tbody>{sensitive.map(row)}</tbody>
          </table>
        </section>
        <p className="text-sm font-medium text-danger">{e('zaloSystemOnly')}</p>
      </div>

      <ConfirmDialog
        open={pending !== null}
        title={e('confirmTitle')}
        body={
          pending
            ? e('confirmBody', {
                permission: root(`perm.${pending.permission}`),
                scope: root(`scope.${pending.scope}`),
              })
            : ''
        }
        confirmLabel={e('confirmOk')}
        onConfirm={() => {
          if (pending) setSelection((s) => ({ ...s, [pending.permission]: pending.scope }));
          setPending(null);
        }}
        onClose={() => setPending(null)}
      />
    </div>
  );
}
