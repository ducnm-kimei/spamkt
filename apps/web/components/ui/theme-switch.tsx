'use client';

import { Monitor, Moon, Sun } from 'lucide-react';
import { useRef } from 'react';
import { useTranslations } from 'use-intl';
import { useTheme } from '@/lib/theme/use-theme';
import { cn } from '@/lib/utils';
import { Button } from './button';

const modes = ['light', 'dark', 'system'] as const;
const icons = { light: Sun, dark: Moon, system: Monitor };

export function ThemeSwitch() {
  const t = useTranslations('theme');
  const [mode, setMode] = useTheme();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div
      role="radiogroup"
      aria-label={t('label')}
      className="inline-flex flex-wrap gap-1 rounded-control border border-line bg-surface p-1"
    >
      {modes.map((item, index) => {
        const Icon = icons[item];
        return (
          <button
            key={item}
            type="button"
            role="radio"
            aria-checked={item === mode}
            tabIndex={item === mode ? 0 : -1}
            ref={(element) => {
              refs.current[index] = element;
            }}
            className={cn(
              'inline-flex h-11 min-w-11 items-center justify-center gap-2 rounded-control px-3 text-sm font-semibold focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand',
              item === mode ? 'bg-brand-soft text-brand-deep' : 'text-ink-muted hover:text-brand',
            )}
            onClick={() => setMode(item)}
            onKeyDown={(event) => {
              const direction =
                event.key === 'ArrowRight' || event.key === 'ArrowDown'
                  ? 1
                  : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                    ? -1
                    : 0;
              if (!direction) return;
              event.preventDefault();
              const next = (index + direction + modes.length) % modes.length;
              setMode(modes[next]!);
              refs.current[next]?.focus();
            }}
          >
            <Icon aria-hidden="true" className="size-4 shrink-0" />
            {t(item)}
          </button>
        );
      })}
    </div>
  );
}

export function ThemeToggle() {
  const t = useTranslations('theme');
  const [mode, setMode] = useTheme();
  const next = modes[(modes.indexOf(mode) + 1) % modes.length]!;
  const Icon = icons[mode];
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={t('toggle', { current: t(mode), next: t(next) })}
      onClick={() => setMode(next)}
    >
      <Icon aria-hidden="true" />
    </Button>
  );
}
