'use client';

import Link from 'next/link';
import { useEffect, useId, useRef } from 'react';
import { cn } from '@/lib/utils';

const tabClasses =
  'inline-flex h-11 min-w-11 shrink-0 items-center justify-center border-b-2 px-4 text-sm whitespace-nowrap focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';
const selectedClasses = (selected: boolean) =>
  selected
    ? 'border-brand font-semibold text-brand'
    : 'border-transparent text-ink-muted hover:text-brand';

export function tabClassName(selected: boolean): string {
  return cn(tabClasses, selectedClasses(selected));
}

export function Tabs({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: readonly { value: string; label: string; panelId: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex gap-1 overflow-x-auto border-b border-line"
    >
      {items.map((item, index) => (
        <button
          key={item.value}
          ref={(element) => {
            refs.current[index] = element;
          }}
          id={`${id}-${index}`}
          type="button"
          role="tab"
          aria-selected={item.value === value}
          aria-controls={item.panelId}
          tabIndex={item.value === value ? 0 : -1}
          className={tabClassName(item.value === value)}
          onClick={() => onChange(item.value)}
          onKeyDown={(event) => {
            let next: number;
            switch (event.key) {
              case 'ArrowRight':
                next = (index + 1) % items.length;
                break;
              case 'ArrowLeft':
                next = (index + items.length - 1) % items.length;
                break;
              case 'Home':
                next = 0;
                break;
              case 'End':
                next = items.length - 1;
                break;
              default:
                return;
            }
            event.preventDefault();
            onChange(items[next]!.value);
            refs.current[next]?.focus();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function TabLinks({
  label,
  items,
  value,
}: {
  label: string;
  items: readonly { href: string; label: string }[];
  value: string;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [value]);

  return (
    <nav ref={ref} aria-label={label} className="flex w-max min-w-full gap-1 border-b border-line">
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          aria-current={value === item.href ? 'page' : undefined}
          className={cn(tabClassName(value === item.href), 'shrink-0 whitespace-nowrap')}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
