'use client';

import { useTranslations } from 'use-intl';
import { Notice } from '@/components/ui/notice';
import type { InventoryNotice } from '@/lib/dashboard/model';

export function InventoryNotices({ notices }: Readonly<{ notices: readonly InventoryNotice[] }>) {
  const t = useTranslations('dashboardInventory');
  if (notices.length === 0) return null;
  return (
    <section aria-label={t('title')} className="grid gap-3">
      {notices.map(({ key, count }) => (
        <Notice key={key} tone="warning" live>
          {t(key, { count })}
        </Notice>
      ))}
    </section>
  );
}
