// S25-07b: catalogue package template helpers shared by the create dialog and the template list.
import type { CustomerPackageTemplate } from '@spamkt/shared';

export type PackageTemplate = CustomerPackageTemplate;

/** "Peel da × 5, Tư vấn × 3". */
export const templateSummary = (t: PackageTemplate) =>
  t.items.map((i) => `${i.serviceName} × ${i.sessionsIncluded ?? '∞'}`).join(', ');
