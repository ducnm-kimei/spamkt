'use client';

// Table (shadcn new-york source, hand-ported to the theme tokens; see lib/utils.ts). Native table
// elements, so screen readers get row and column navigation for free. Rules for callers:
// - give the table a name: <Table aria-label> or a <caption> (TableCaption);
// - header cells are <TableHead scope="col"> (the default); a row header is <TableHead scope="row">;
// - the wrapper scrolls sideways on a narrow phone and is focusable so the keyboard can scroll it.
import { createContext, useContext, type ComponentProps } from 'react';
import { cn } from '@/lib/utils';

const StackContext = createContext(false);

type TableProps = ComponentProps<'table'> & {
  containerClassName?: string;
  stackOnPhone?: boolean;
};

export function Table({
  className,
  containerClassName,
  stackOnPhone = false,
  ...props
}: TableProps) {
  const name = props['aria-label'];
  return (
    // A scrollable region must be reachable by keyboard; role=region needs a name, so it only
    // appears when the table itself is named (a <caption> alone does not name the region).
    <StackContext.Provider value={stackOnPhone}>
      <div
        data-slot="table-container"
        className={cn('relative w-full overflow-x-auto', containerClassName)}
        {...(name ? { role: 'region', 'aria-label': props['aria-label'], tabIndex: 0 } : {})}
      >
        <table
          role={stackOnPhone ? 'table' : undefined}
          data-slot="table"
          className={cn('w-full caption-bottom text-sm', stackOnPhone && 'phone:block', className)}
          {...props}
        />
      </div>
    </StackContext.Provider>
  );
}

export function TableHeader({ className, ...props }: ComponentProps<'thead'>) {
  const stacked = useContext(StackContext);
  return (
    <thead
      role={stacked ? 'rowgroup' : undefined}
      data-slot="table-header"
      className={cn('border-b border-line', stacked && 'phone:sr-only', className)}
      {...props}
    />
  );
}

export function TableBody({ className, ...props }: ComponentProps<'tbody'>) {
  const stacked = useContext(StackContext);
  return (
    <tbody
      role={stacked ? 'rowgroup' : undefined}
      data-slot="table-body"
      className={cn(
        '[&_tr:last-child]:border-0',
        stacked && 'phone:block phone:[&_tr:last-child]:border',
        className,
      )}
      {...props}
    />
  );
}

export function TableRow({ className, ...props }: ComponentProps<'tr'>) {
  const stacked = useContext(StackContext);
  return (
    <tr
      role={stacked ? 'row' : undefined}
      data-slot="table-row"
      className={cn(
        'border-b border-line transition-colors hover:bg-line/30',
        stacked && 'phone:mb-3 phone:block phone:rounded-card phone:border phone:p-3',
        className,
      )}
      {...props}
    />
  );
}

export function TableHead({ className, scope = 'col', ...props }: ComponentProps<'th'>) {
  const stacked = useContext(StackContext);
  return (
    <th
      data-slot="table-head"
      scope={scope}
      role={stacked ? (scope === 'row' ? 'rowheader' : 'columnheader') : undefined}
      className={cn(
        'h-10 bg-surface px-3 text-left text-xs align-middle font-medium whitespace-nowrap text-ink-muted',
        stacked && scope === 'row' && 'phone:block phone:h-auto phone:py-3',
        className,
      )}
      {...props}
    />
  );
}

export function TableCell({
  className,
  label,
  ...props
}: ComponentProps<'td'> & { label?: string }) {
  const stacked = useContext(StackContext);
  return (
    <td
      data-slot="table-cell"
      role={stacked ? 'cell' : undefined}
      data-label={label}
      className={cn(
        'px-3 py-4 align-middle',
        stacked &&
          'phone:flex phone:items-center phone:justify-between phone:gap-3 phone:px-0 phone:py-2 phone:before:text-xs phone:before:text-ink-muted phone:before:content-[attr(data-label)]',
        className,
      )}
      {...props}
    />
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
