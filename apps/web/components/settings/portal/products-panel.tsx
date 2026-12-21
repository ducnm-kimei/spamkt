'use client';

import { useUpdatePortalProduct, type PortalProductRow } from '@/lib/portal/settings';
import { PublicationPanel, type PublicationSave } from './publication-panel';

function useSaveProduct() {
  const save = useUpdatePortalProduct();
  return {
    isPending: save.isPending,
    mutateAsync: ({ id, ...body }: PublicationSave) => save.mutateAsync({ productId: id, ...body }),
  };
}

export function ProductsPanel({
  rows,
  editable,
}: Readonly<{ rows: PortalProductRow[]; editable: boolean }>) {
  return (
    <PublicationPanel
      namespace="settings.portal.publication.products"
      editable={editable}
      useSave={useSaveProduct}
      rows={rows.map(({ productId, category, ...row }) => ({
        ...row,
        id: productId,
        meta: category,
        warning: null,
      }))}
    />
  );
}
