'use client';
// S34-03b; US-CUS-21; invariants 5, 7: pieces of the "Nhắn Zalo" flow. No id is ever shown and the
// avatar link is only used as an image source.
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';

export interface ZaloAccountOption {
  channelAccountId: string;
  displayName: string | null;
  note: string;
  disabled: boolean;
}

export function ZaloAccountPicker({
  options,
  value,
  busy,
  onChange,
}: Readonly<{
  options: ZaloAccountOption[];
  value: string | null;
  busy: boolean;
  onChange: (channelAccountId: string) => void;
}>) {
  const t = useTranslations('customers.zaloOutreach');
  const name = useId();
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-sm font-medium">{t('pick')}</legend>
      {options.map((option) => (
        <label
          key={option.channelAccountId}
          className="flex min-h-11 items-center gap-3 rounded-control border border-line px-3 py-2 has-disabled:opacity-60"
        >
          <input
            type="radio"
            name={name}
            checked={value === option.channelAccountId}
            disabled={option.disabled}
            aria-disabled={busy || undefined}
            onChange={() => {
              if (!busy) onChange(option.channelAccountId);
            }}
          />
          <span className="flex min-w-0 flex-col">
            <span className="break-words">{option.displayName ?? t('unnamedAccount')}</span>
            <span className="text-xs text-ink-muted">{option.note}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export function ZaloFoundPerson({
  displayName,
  avatarUrl,
}: Readonly<{ displayName: string | null; avatarUrl: string | null }>) {
  const t = useTranslations('customers.zaloOutreach');
  const name = displayName ?? t('unknownName');
  return (
    <div role="status" className="flex items-center gap-3">
      <Avatar decorative size="lg" src={avatarUrl} name={name} />
      <span className="min-w-0 font-semibold break-words">{name}</span>
    </div>
  );
}
