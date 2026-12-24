'use client';
import { Store } from 'lucide-react';
import { useState } from 'react';
import { avatarInitials } from '@/components/ui/avatar';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

export function TenantLogoTile({
  name,
  logoUrl,
  className,
}: Readonly<{ name?: string; logoUrl?: string | null; className?: string }>) {
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = Boolean(logoUrl) && failed !== logoUrl;
  const initials = avatarInitials(name ?? '');
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-control border border-line bg-brand-soft text-sm font-semibold text-brand',
        className,
      )}
    >
      {showImage ? (
        // A plain <img>: a short-lived signed URL of the tenant's own logo, nothing to optimise.
        <img
          src={logoUrl!}
          alt=""
          onError={() => setFailed(logoUrl!)}
          className="size-full object-contain"
        />
      ) : initials ? (
        initials
      ) : (
        <Store aria-hidden="true" className="size-5" />
      )}
    </span>
  );
}

export function TenantBrand({
  name,
  logoUrl,
  className,
}: Readonly<{ name?: string; logoUrl?: string | null; className?: string }>) {
  return (
    <div className={cn('flex min-w-0 items-center gap-3', className)}>
      <TenantLogoTile name={name} logoUrl={logoUrl} />
      {name ? (
        <p title={name} className="min-w-0 flex-1 truncate text-sm font-semibold">
          {name}
        </p>
      ) : (
        <Skeleton className="h-4 w-24" />
      )}
    </div>
  );
}
