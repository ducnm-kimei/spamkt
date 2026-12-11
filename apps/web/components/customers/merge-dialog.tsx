'use client';
// S3-18e; US-CUS-05; brainstorm §3.7; invariants 2, 3, 5, 7: "Gộp hồ sơ". Two columns from the
// duplicate pair (phones already masked, same phone only, never Zalo id); the open profile is kept
// unless the user picks the other. Two steps: this dialog, then a confirmation. The versions are
// the pair's. Errors use fixed sentences, never a name or a phone.
import { CUSTOMER_ERROR_CODES } from '@spamkt/shared';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useMergeCustomers } from '@/lib/customers/queries';

export type DuplicatePair = components['schemas']['CustomerDuplicateDto'];

type Failure = 'conflict' | 'notDuplicate' | 'crossBranch' | 'generic' | 'gone';

function errorKey(error: unknown): Failure {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 403 || error.status === 404) return 'gone';
  if (error.code === CUSTOMER_ERROR_CODES.MERGE_NOT_DUPLICATE) return 'notDuplicate';
  if (error.code === CUSTOMER_ERROR_CODES.MERGE_CROSS_BRANCH) return 'crossBranch';
  return error.status === 409 ? 'conflict' : 'generic';
}

export function MergeDialog({
  open,
  currentId,
  pair,
  onClose,
}: Readonly<{ open: boolean; currentId: string; pair: DuplicatePair; onClose: () => void }>) {
  const t = useTranslations('customers');
  const router = useRouter();
  const { toast } = useToast();
  const group = useId();
  const merge = useMergeCustomers();
  const [keptId, setKeptId] = useState(currentId);
  const [confirming, setConfirming] = useState(false);
  const kept = pair.customers.find((side) => side.id === keptId);
  const merged = pair.customers.find((side) => side.id !== keptId);
  const run = () => {
    if (!kept || !merged) return;
    merge.mutate(
      {
        keptId: kept.id,
        mergedId: merged.id,
        keptVersion: kept.version,
        mergedVersion: merged.version,
      },
      {
        onError: (error) => {
          // Stale versions: close both dialogs so reopening takes the refreshed pair.
          if (errorKey(error) !== 'conflict') return;
          toast({ title: t('merge.error.conflict'), kind: 'error' });
          setConfirming(false);
          onClose();
        },
        onSuccess: () => {
          toast({ title: t('merge.done') });
          setConfirming(false);
          onClose();
          router.replace(`/khach-hang/${kept.id}`);
        },
      },
    );
  };
  const failure = merge.error ? errorKey(merge.error) : null;
  const sentence =
    failure === null
      ? null
      : failure === 'gone'
        ? t('profile.notFound')
        : t(`merge.error.${failure}`);
  return (
    <>
      <Dialog
        open={open && !confirming}
        onOpenChange={(next) => {
          // Closing it to show the confirmation is not a dismissal.
          if (!next && !confirming) onClose();
        }}
        title={t('merge.title')}
        description={t('merge.description')}
        className="sm:max-w-2xl"
        footer={
          <>
            <Button variant="outline" onClick={onClose}>
              {t('edit.cancel')}
            </Button>
            <Button onClick={() => setConfirming(true)}>{t('merge.action')}</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Notice tone="warning">
            <p>{t('merge.warning')}</p>
          </Notice>
          <div className="grid gap-3 phone:grid-cols-1 sm:grid-cols-2">
            {pair.customers.map((side) => (
              <label
                key={side.id}
                className="flex min-h-11 cursor-pointer flex-col gap-1 rounded-control border border-line p-3 text-sm has-[:checked]:border-brand has-[:checked]:bg-brand-soft"
              >
                <span className="font-medium break-words text-ink">
                  {side.name?.trim() || t('unnamed')}
                </span>
                <span className="text-ink-muted">{side.phone ?? t('list.noPhone')}</span>
                {side.primaryBranch?.name ? (
                  <small className="text-ink-muted">{side.primaryBranch?.name}</small>
                ) : null}
                <span className="mt-1 flex items-center gap-2">
                  <input
                    type="radio"
                    name={group}
                    checked={side.id === keptId}
                    onChange={() => setKeptId(side.id)}
                    className="size-4 accent-brand"
                  />
                  {t('merge.keep')}
                </span>
              </label>
            ))}
          </div>
        </div>
      </Dialog>
      <ConfirmDialog
        open={open && confirming}
        title={t('merge.confirmTitle')}
        body={t('merge.confirmBody')}
        confirmLabel={t('merge.confirm')}
        pending={merge.isPending}
        error={sentence}
        onConfirm={run}
        onClose={() => {
          if (merge.isPending) return;
          setConfirming(false);
          merge.reset();
        }}
      />
    </>
  );
}
