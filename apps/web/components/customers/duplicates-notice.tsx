'use client';
// S3-18b; US-CUS-04; brainstorm §3.3; invariants 2, 5, 7: the strip over the list for possible
// duplicates (same phone only, never by Zalo id). Asked only with customer.edit; the API already
// keeps pairs whose two sides the user may see and masks the phones. No merge here: it is done on
// the profile (S3-18e), so each pair only links to the first side.
import { GitMerge } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { can, type Me } from '@/lib/auth/use-me';
import { useCustomerDuplicates } from '@/lib/customers/queries';

export function DuplicatesNotice({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('customers');
  const [open, setOpen] = useState(false);
  const duplicates = useCustomerDuplicates(null, can(me, 'customer.edit'));
  const pairs = duplicates.data?.items ?? [];
  if (pairs.length === 0) return null;

  return (
    <>
      <Notice tone="warning" icon={GitMerge}>
        <p className="font-medium">{t('duplicates.notice', { count: pairs.length })}</p>
        <Button variant="outline" className="mt-2" onClick={() => setOpen(true)}>
          {t('duplicates.open')}
        </Button>
      </Notice>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={t('duplicates.title')}
        description={t('duplicates.description')}
        className="sm:max-w-2xl"
      >
        <ul className="flex flex-col gap-3">
          {pairs.map((pair, index) => {
            const first = pair.customers[0];
            return (
              <li
                key={pair.customers.map((side) => side.id).join('/') || index}
                className="flex flex-col gap-2 rounded-control border border-line p-3"
              >
                <ul className="flex flex-col gap-2">
                  {pair.customers.map((side) => (
                    <li key={side.id} className="flex flex-col text-sm">
                      <span className="font-medium break-words text-ink">
                        {side.name?.trim() || t('unnamed')}
                      </span>
                      <span className="text-ink-muted">{side.phone ?? t('list.noPhone')}</span>
                      {side.primaryBranch?.name ? (
                        <small className="text-ink-muted">{side.primaryBranch?.name}</small>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {first ? (
                  <Link
                    href={`/khach-hang/${first.id}`}
                    className="inline-flex min-h-11 items-center self-start font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                  >
                    {t('duplicates.openProfile')}
                  </Link>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Dialog>
    </>
  );
}
