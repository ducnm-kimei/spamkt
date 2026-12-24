'use client';
// S13-02a; invariants 2, 7: the read-only "Liệu trình" tab. Any failed read hides every number.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { WalkInButton } from '@/components/appointments/walk-in-button';
import { WalkInDialog } from '@/components/appointments/walk-in-dialog';
import {
  CancelPackageDialog,
  ReverseSessionDialog,
  UseSessionDialog,
} from '@/components/packages/package-action-dialogs';
import { PackageCard } from '@/components/packages/package-card';
import { PackageFormDialog } from '@/components/packages/package-form-dialog';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { walkInBranches } from '@/lib/appointments/walk-in';
import { can, useMe } from '@/lib/auth/use-me';
import {
  canEditPackage,
  canReversePackage,
  canUseSession,
  matchesFilter,
  PACKAGE_FILTERS,
  type CustomerPackage,
  type PackageFilter,
} from '@/lib/packages/model';
import { useCustomerPackages } from '@/lib/packages/queries';

/** Holds the walk-in dialog above the list: a failed refetch replaces the list with a notice, and an
 * unmounted dialog would lose the key it needs to resend an uncertain write. */
export function PackagesTab({
  customerId,
  customerName = null,
}: Readonly<{ customerId: string; customerName?: string | null }>) {
  const me = useMe();
  const [walkingIn, setWalkingIn] = useState(false);
  return (
    <>
      <PackageList customerId={customerId} onWalkIn={() => setWalkingIn(true)} />
      {walkingIn && me.data ? (
        <WalkInDialog
          me={me.data}
          customer={{ id: customerId, name: customerName }}
          onClose={() => setWalkingIn(false)}
        />
      ) : null}
    </>
  );
}

function PackageList({
  customerId,
  onWalkIn,
}: Readonly<{ customerId: string; onWalkIn: () => void }>) {
  const t = useTranslations('customers.packages');
  const packages = useCustomerPackages(customerId);
  const me = useMe();
  const canWrite = me.data !== undefined && can(me.data, 'customer.package');
  const [filter, setFilter] = useState<PackageFilter>('active');
  const [dialog, setDialog] = useState<
    | { kind: 'create' }
    | { kind: 'edit' | 'cancel' | 'use' | 'reverse'; pkg: CustomerPackage }
    | null
  >(null);
  const createButton = canWrite ? (
    <Button onClick={() => setDialog({ kind: 'create' })}>{t('form.create')}</Button>
  ) : null;
  const canWalkIn = me.data !== undefined && walkInBranches(me.data).length > 0;
  const toolbarActions =
    canWrite || canWalkIn ? (
      <>
        <WalkInButton me={me.data} onOpen={onWalkIn} />
        {createButton}
      </>
    ) : null;
  const close = () => setDialog(null);
  let dialogs = null;
  if (dialog?.kind === 'cancel') {
    dialogs = <CancelPackageDialog customerId={customerId} pkg={dialog.pkg} onClose={close} />;
  } else if (dialog?.kind === 'use') {
    dialogs = <UseSessionDialog customerId={customerId} pkg={dialog.pkg} onClose={close} />;
  } else if (dialog?.kind === 'reverse') {
    dialogs = <ReverseSessionDialog customerId={customerId} pkg={dialog.pkg} onClose={close} />;
  } else if (dialog) {
    dialogs = (
      <PackageFormDialog
        customerId={customerId}
        pkg={dialog.kind === 'edit' ? dialog.pkg : undefined}
        onClose={close}
      />
    );
  }

  if (packages.isError) {
    return (
      <Notice tone="danger" live>
        <p className="font-medium">{t('loadError')}</p>
        <Button variant="outline" className="mt-2" onClick={() => void packages.refetch()}>
          {t('retry')}
        </Button>
      </Notice>
    );
  }
  if (!packages.complete) {
    return (
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
      </div>
    );
  }
  const list = (packages.data?.pages ?? []).flatMap((page) => page.items);
  if (list.length === 0) {
    return (
      <>
        <EmptyState title={t('emptyTitle')} description={t('empty')} actions={toolbarActions} />
        {dialogs}
      </>
    );
  }
  const shown = list.filter((pkg) => matchesFilter(pkg, filter));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label={t('filter.label')} className="flex flex-wrap gap-2">
          {PACKAGE_FILTERS.map((key) => (
            <Button
              key={key}
              variant={filter === key ? 'default' : 'outline'}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {t(`filter.${key}`)}
            </Button>
          ))}
        </div>
        {toolbarActions ? <div className="flex flex-wrap gap-2">{toolbarActions}</div> : null}
      </div>
      {shown.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('emptyFilter')}</p>
      ) : (
        shown.map((pkg) => (
          <PackageCard
            key={pkg.id}
            customerId={customerId}
            pkg={pkg}
            actions={(titleId) => {
              if (!canWrite) return null;
              const button = (kind: 'use' | 'reverse' | 'edit' | 'cancel', label: string) => (
                <Button
                  variant="outline"
                  aria-describedby={titleId}
                  onClick={() => setDialog({ kind, pkg })}
                >
                  {label}
                </Button>
              );
              return (
                <>
                  {canUseSession(pkg) ? button('use', t('actions.use')) : null}
                  {canReversePackage(pkg) ? button('reverse', t('actions.reverse')) : null}
                  {canEditPackage(pkg) ? button('edit', t('form.edit')) : null}
                  {canEditPackage(pkg) && pkg.status !== 'expired'
                    ? button('cancel', t('actions.cancel'))
                    : null}
                </>
              );
            }}
          />
        ))
      )}
      {dialogs}
    </div>
  );
}
