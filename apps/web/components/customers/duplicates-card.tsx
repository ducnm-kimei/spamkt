'use client';
// S3-18e; US-CUS-05; brainstorm §3.7; invariants 2, 5, 7: "Có thể trùng" on the profile. Only with
// the server flag `canEdit`; the pairs are the API's (same phone, scoped, masked). Nothing renders
// when there is none.
import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { MergeDialog, type DuplicatePair } from '@/components/customers/merge-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useCustomerDuplicates } from '@/lib/customers/queries';

export function DuplicatesCard({
  profileId,
  canEdit,
}: Readonly<{ profileId: string; canEdit: boolean }>) {
  const t = useTranslations('customers');
  const duplicates = useCustomerDuplicates(profileId, canEdit);
  const [open, setOpen] = useState<DuplicatePair | null>(null);
  const pairs = (duplicates.data?.items ?? []).filter((pair) =>
    pair.customers.some((side) => side.id === profileId),
  );
  if (!canEdit || pairs.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('merge.section')}</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col gap-3">
          {pairs.map((pair) => {
            const other = pair.customers.find((side) => side.id !== profileId);
            if (!other) return null;
            return (
              <li key={other.id} className="flex flex-col gap-2 text-sm">
                <span className="font-medium break-words text-ink">
                  {other.name?.trim() || t('unnamed')}
                  <span className="font-normal text-ink-muted"> · {t('merge.samePhone')}</span>
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    href={`/khach-hang/${other.id}`}
                    className="inline-flex min-h-11 items-center font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                  >
                    {t('duplicates.openProfile')}
                  </Link>
                  <Button variant="outline" size="sm" onClick={() => setOpen(pair)}>
                    {t('merge.open')}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
      {open ? (
        <MergeDialog open currentId={profileId} pair={open} onClose={() => setOpen(null)} />
      ) : null}
    </Card>
  );
}
