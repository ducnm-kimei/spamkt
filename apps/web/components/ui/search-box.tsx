'use client';

import { Search } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import { Input } from './input';

export function SearchBox({
  label,
  onChange,
  className,
  ...props
}: Omit<ComponentProps<'input'>, 'type' | 'onChange' | 'aria-label'> & {
  label: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="relative">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-muted"
      />
      <Input
        {...props}
        type="search"
        aria-label={label}
        className={cn('pl-10', className)}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
