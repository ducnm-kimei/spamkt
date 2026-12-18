'use client';
// The "Tài khoản" tab (S12-05b): who is signed in, then the notification settings of this device.
import { t } from '../lib/i18n';
import { isUnauthenticated, useMe } from '../lib/portal/booking';
import { GuestTab } from './guest-tab';
import { ConsentRow } from './consent-row';
import { PushSettings } from './push-settings';

export function AccountTab() {
  const me = useMe();
  if (me.isPending) {
    return (
      <div aria-label={t('guest.loading')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  }
  if (me.isError) {
    const status = (me.error as { status?: number }).status;
    if (isUnauthenticated(me.error) || status === 404) return <GuestTab tab="tai-khoan" />;
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void me.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }
  return (
    <>
      <section className="khach-card">
        <h2 className="khach-section-title">{me.data.customer.displayName ?? ''}</h2>
        <p>{me.data.account.phoneMasked}</p>
      </section>
      <PushSettings />
      <ConsentRow />
    </>
  );
}
