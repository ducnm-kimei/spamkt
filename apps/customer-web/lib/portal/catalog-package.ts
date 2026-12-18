import { t } from '../i18n';
import type { PublicPackage } from './public';

/** "10 buổi Facial + 2 buổi Massage": one line per service of the package. */
export function packageSummary(items: PublicPackage['items']): string {
  return items
    .map((item) =>
      t('catalogPackages.sessionLine', { n: item.sessionsIncluded, name: item.serviceName }),
    )
    .join(' + ');
}
