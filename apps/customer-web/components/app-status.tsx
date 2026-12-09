'use client';
// App-wide status banners: offline (what the browser believes) and a new app version waiting to
// activate. Nothing is stored; the update only applies when the customer presses "Cập nhật".
import { RefreshCw, WifiOff } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { t } from '../lib/i18n';
import { applyUpdate, useWaitingWorker } from '../lib/pwa-registration';

const subscribeOnline = (notify: () => void) => {
  window.addEventListener('online', notify);
  window.addEventListener('offline', notify);
  return () => {
    window.removeEventListener('online', notify);
    window.removeEventListener('offline', notify);
  };
};

/** True on the server and until the browser reports otherwise; it only picks a banner, never gates a call. */
function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
}

export function AppStatus() {
  const online = useOnline();
  const waiting = useWaitingWorker();
  // Keyed to the worker the customer pressed for: a newer waiting worker offers the button again.
  const [updatingFor, setUpdatingFor] = useState<ServiceWorker | null>(null);
  const updating = waiting !== null && updatingFor === waiting;
  if (online && !waiting) return null;
  return (
    <div className="khach-status">
      {online ? null : (
        <div className="khach-banner" role="status">
          <WifiOff aria-hidden="true" size={20} />
          <span>{t('status.offline')}</span>
        </div>
      )}
      {waiting ? (
        <div className="khach-banner" role="status">
          <RefreshCw aria-hidden="true" size={20} />
          <span>{t('status.update')}</span>
          <button
            className="khach-banner-action"
            disabled={updating}
            onClick={() => {
              setUpdatingFor(waiting);
              applyUpdate(waiting, { window });
            }}
            type="button"
          >
            {updating ? t('status.updating') : t('status.updateAction')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
