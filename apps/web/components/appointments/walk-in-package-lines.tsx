'use client';
// S30-03b: picks the bought package line a walk-in uses, or none.
import { isExpiringSoon } from '@spamkt/shared';
import { useId, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { todayInVietnam } from '@/lib/appointments/model';
import type { WalkInLine } from '@/lib/appointments/walk-in';
import { packageDay } from '@/lib/packages/model';
import { cn } from '@/lib/utils';

function Row({
  name,
  value,
  checked,
  blocked = false,
  onChange,
  children,
}: {
  name: string;
  value: string;
  checked: boolean;
  blocked?: boolean;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <label
      className={cn(
        'flex min-h-11 items-center gap-3 rounded-control border p-3 text-sm',
        checked ? 'border-brand bg-brand-soft' : 'border-line',
        blocked ? 'cursor-not-allowed text-ink-muted' : 'cursor-pointer',
      )}
    >
      <input
        type="radio"
        className="size-4 shrink-0 accent-brand"
        name={name}
        value={value}
        checked={checked}
        disabled={blocked}
        onChange={() => onChange(value)}
      />
      <span className="grid min-w-0 gap-1 wrap-break-word">{children}</span>
    </label>
  );
}

export function WalkInPackageLines({
  lines,
  value,
  onChange,
  disabled,
}: {
  lines: WalkInLine[];
  /** An item id, `'none'`, or null when nothing is chosen yet. */
  value: string | null;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const t = useTranslations('appointments.walkIn.lines');
  const name = useId();
  const today = todayInVietnam();
  return (
    <fieldset className="grid min-w-0 gap-2" disabled={disabled}>
      <legend className="mb-2 text-sm font-medium">{t('legend')}</legend>
      {lines.length === 0 ? <p className="text-sm text-ink-muted">{t('empty')}</p> : null}
      {lines.map((line) => (
        <Row
          key={line.itemId}
          name={name}
          value={line.itemId}
          checked={value === line.itemId}
          blocked={line.blocked !== null}
          onChange={onChange}
        >
          <span className="font-medium">{line.serviceName}</span>
          <span className="text-ink-muted">{line.packageTitle}</span>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {line.remaining === null ? t('unlimited') : t('left', { remaining: line.remaining })}
            </span>
            <span>
              {line.expiresOn === null
                ? t('noExpiry')
                : t('expires', { date: packageDay(line.expiresOn) })}
            </span>
            {isExpiringSoon({ expiresOn: line.expiresOn, displayStatus: 'active' }, today) ? (
              <Badge tone="warning">{t('expiringSoon')}</Badge>
            ) : null}
          </span>
          {line.blocked === 'branch' ? (
            <span>{t('blockedBranch', { branch: line.branchName ?? '' })}</span>
          ) : null}
          {line.blocked === 'service' ? <span>{t('blockedService')}</span> : null}
        </Row>
      ))}
      <Row name={name} value="none" checked={value === 'none'} onChange={onChange}>
        <span className="font-medium">{t('none')}</span>
        <span className="text-ink-muted">{t('noneNote')}</span>
      </Row>
    </fieldset>
  );
}
