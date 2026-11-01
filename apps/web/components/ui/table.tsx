// Table (shadcn new-york source, hand-ported to the theme tokens; see lib/utils.ts). Native table
// elements, so screen readers get row and column navigation for free. Rules for callers:
// - give the table a name: <Table aria-label> or a <caption> (TableCaption);
// - header cells are <TableHead scope="col"> (the default); a row header is <TableHead scope="row">;
// - the wrapper scrolls sideways on a narrow phone and is focusable so the keyboard can scroll it.
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

type TableProps = ComponentProps<'table'> & { containerClassName?: string };

export function Table({ className, containerClassName, ...props }: TableProps) {
  const name = props['aria-label'];
  return (
    // A scrollable region must be reachable by keyboard; role=region needs a name, so it only
    // appears when the table itself is named (a <caption> alone does not name the region).
    <div
      data-slot="table-container"
      className={cn('relative w-full overflow-x-auto', containerClassName)}
      {...(name ? { role: 'region', 'aria-label': props['aria-label'], tabIndex: 0 } : {})}
    >
      <table
        data-slot="table"
        className={cn('w-full caption-bottom text-sm', className)}
        {...props}
      />
    </div>
  );
}

export function TableHeader({ className, ...props }: ComponentProps<'thead'>) {
  return (
    <thead data-slot="table-header" className={cn('border-b border-line', className)} {...props} />
  );
}

export function TableBody({ className, ...props }: ComponentProps<'tbody'>) {
  return (
    <tbody
      data-slot="table-body"
      className={cn('[&_tr:last-child]:border-0', className)}
      {...props}
    />
  );
}

export function TableRow({ className, ...props }: ComponentProps<'tr'>) {
  return (
    <tr
      data-slot="table-row"
      className={cn('border-b border-line transition-colors hover:bg-line/30', className)}
      {...props}
    />
  );
}

export function TableHead({ className, scope = 'col', ...props }: ComponentProps<'th'>) {
  return (
    <th
      data-slot="table-head"
      scope={scope}
      className={cn(
        'h-10 px-3 text-left align-middle font-medium whitespace-nowrap text-ink-muted',
        className,
      )}
      {...props}
    />
  );
}

export function TableCell({ className, ...props }: ComponentProps<'td'>) {
  return (
    <td data-slot="table-cell" className={cn('px-3 py-2 align-middle', className)} {...props} />
  );
}

export function TableCaption({ className, ...props }: ComponentProps<'caption'>) {
  return (
    <caption
      data-slot="table-caption"
      className={cn('mt-3 text-sm text-ink-muted', className)}
      {...props}
    />
  );
}
