// Readable before/after of an audit row (S1-23). The API already sends ids, counts, flags and closed
// codes only; a personal or free-text field arrives as the marker `changed`, shown as "đã thay đổi".
// Permission keys and scopes are shown as they are. Nothing here is logged or stored.
import { useTranslations } from 'use-intl';

const CHANGED = 'changed';
type Values = Record<string, unknown> | null;

function useRender() {
  const t = useTranslations('audit.value');
  const render = (value: unknown): string => {
    if (value === CHANGED) return t('changed');
    if (value === null || value === undefined) return t('none');
    if (typeof value === 'boolean') return value ? t('yes') : t('no');
    if (typeof value === 'number' || typeof value === 'string') return String(value);
    if (Array.isArray(value)) {
      if (value.length === 0) return t('none');
      return value.map(render).join(', ');
    }
    if (typeof value === 'object') {
      const o = value as Record<string, unknown>;
      // A role grant: "customer.view (branch)".
      if (typeof o.permission === 'string' && typeof o.scope === 'string') {
        return `${o.permission} (${o.scope})`;
      }
      return Object.entries(o)
        .map(([k, v]) => `${k}: ${render(v)}`)
        .join('; ');
    }
    return t('changed');
  };
  return render;
}

export function AuditValues({ label, values }: Readonly<{ label: string; values: Values }>) {
  const render = useRender();
  const entries = values === null ? [] : Object.entries(values);
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-xs font-semibold text-ink-muted">{label}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        {entries.map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="font-mono text-ink-muted">{key}</dt>
            <dd className="break-words">{render(value)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
