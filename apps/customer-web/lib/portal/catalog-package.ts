import { t } from '../i18n';
import type { PublicPackage } from './public';

/** One service of a package; a null session count is unlimited. */
export function packageLine(item: PublicPackage['items'][number]): string {
  return item.sessionsIncluded === null
    ? t('catalogPackages.sessionLineUnlimited', { name: item.serviceName })
    : t('catalogPackages.sessionLine', { n: item.sessionsIncluded, name: item.serviceName });
}

/** "10 buổi Facial + 2 buổi Massage": one line per service of the package. */
export function packageSummary(items: PublicPackage['items']): string {
  return items.map(packageLine).join(' + ');
}
