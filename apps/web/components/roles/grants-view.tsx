'use client';
// Read-only grants of a role grouped by module: system roles, and custom roles on a phone.
import { useTranslations } from 'use-intl';
import type { AppMessages } from '@/lib/i18n';
import { catalogueByModule } from '@/lib/roles/catalogue';

export function GrantsView({
  grants,
}: Readonly<{ grants: readonly { permission: string; scope: string }[] }>) {
  const t = useTranslations('roles');
  const root = useTranslations();
  const granted = new Map(grants.map((g) => [g.permission, g.scope]));
  return (
    <div className="flex flex-col gap-4">
      {catalogueByModule().map(({ module, entries }) => {
        const label = root(`permModule.${module as keyof AppMessages['permModule']}`);
        return (
          <section
            key={module}
            aria-label={label}
            className="rounded-card border border-line bg-surface-raised p-[22px] shadow-card phone:p-[18px]"
          >
            <h2 className="mb-2 text-base font-semibold">{label}</h2>
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
              {entries.map((entry) => (
                <div key={entry.permission} className="contents">
                  <dt>
                    {root(`perm.${entry.permission}`)}{' '}
                    <code className="text-xs text-ink-muted">{entry.permission}</code>
                    {entry.sensitive ? (
                      <span className="ml-1 text-xs text-ink-muted">· {t('detail.sensitive')}</span>
                    ) : null}
                    {entry.phase === 2 ? (
                      <span className="ml-1 text-xs text-ink-muted">· {t('detail.phase2')}</span>
                    ) : null}
                  </dt>
                  <dd className="font-medium">
                    {root(
                      `scope.${(granted.get(entry.permission) ?? 'none') as keyof AppMessages['scope']}`,
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        );
      })}
    </div>
  );
}
