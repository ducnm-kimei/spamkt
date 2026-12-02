'use client';

import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';

export function LowStockBadge({ lowStock }: Readonly<{ lowStock?: boolean | undefined }>) {
  const t = useTranslations('inventory.products');
  return lowStock === true ? <Badge tone="warning">{t('lowStock')}</Badge> : null;
}
