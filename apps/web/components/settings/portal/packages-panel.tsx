'use client';

import { useTranslations } from 'use-intl';
import { useUpdatePortalPackage, type PortalPackageRow } from '@/lib/portal/settings';
import { PublicationPanel, type PublicationSave } from './publication-panel';

function useSavePackage() {
  const save = useUpdatePortalPackage();
  return {
    isPending: save.isPending,
    mutateAsync: ({ id, ...body }: PublicationSave) => save.mutateAsync({ packageId: id, ...body }),
  };
}

export function PackagesPanel({
  rows,
  editable,
}: Readonly<{ rows: PortalPackageRow[]; editable: boolean }>) {
  const t = useTranslations('settings.portal.publication.packages');
  return (
    <PublicationPanel
      namespace="settings.portal.publication.packages"
      editable={editable}
      useSave={useSavePackage}
      rows={rows.map(({ packageId, itemCount, blockedByArchivedService, ...row }) => ({
        ...row,
        id: packageId,
        meta: t('items', { count: itemCount }),
        warning: blockedByArchivedService ? t('blocked') : null,
      }))}
    />
  );
}
