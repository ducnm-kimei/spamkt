// The permission catalogue grouped by module for the role screens. It comes from packages/shared
// (the same table GET /permissions serves and the API enforces), so there is no second copy here.
import { permissionCatalogueResponse, type PermissionCatalogueEntry } from '@spamkt/shared';

export interface ModuleGroup {
  readonly module: string;
  readonly entries: readonly PermissionCatalogueEntry[];
}

export function catalogueByModule(): ModuleGroup[] {
  const groups = new Map<string, PermissionCatalogueEntry[]>();
  for (const entry of permissionCatalogueResponse().items) {
    const list = groups.get(entry.module) ?? [];
    list.push(entry);
    groups.set(entry.module, list);
  }
  return [...groups].map(([module, entries]) => ({ module, entries }));
}
