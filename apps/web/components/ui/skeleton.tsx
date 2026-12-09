import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      {...props}
      aria-hidden={props.role === 'status' ? undefined : true}
      className={cn('h-4 animate-pulse rounded-card bg-line motion-reduce:animate-none', className)}
    />
  );
}

export function SkeletonGroup(props: ComponentProps<'div'>) {
  return <div {...props} aria-busy="true" />;
}
