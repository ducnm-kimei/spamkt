'use client';
// The "Tài khoản" tab (S12-05b): who is signed in, then the notification settings of this device.
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { t } from '../lib/i18n';
import { portalAuth } from '../lib/portal/auth';
import { ME_KEY, isUnauthenticated, useMe } from '../lib/portal/booking';
import { purgeClinicalCache } from '../lib/portal/clinical';
import { useBranches } from '../lib/portal/public';
import { ChangePasswordForm } from './change-password-form';
import { ContactSheet } from './contact-sheet';
import { GuestTab } from './guest-tab';
import { ConsentRow } from './consent-row';
import { PushSettings } from './push-settings';

export function AccountTab() {
  const me = useMe();
  const router = useRouter();
  const queryClient = useQueryClient();
  const branches = useBranches().data?.branches ?? [];
  const contactable = branches.some((b) => b.publicPhoneE164 !== null || b.zaloUrl !== null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const leaving = useRef(false);

  async function signOut(to: string) {
    if (leaving.current) return;
    leaving.current = true;
    setLoggingOut(true);
    setLogoutFailed(false);
    try {
      await portalAuth().logout();
    } catch (error) {
      if (!isUnauthenticated(error)) {
        leaving.current = false;
        setLoggingOut(false);
        setLogoutFailed(true);
        return;
      }
    }
    await purgeClinicalCache(queryClient);
    queryClient.removeQueries({ queryKey: ME_KEY });
    router.replace(to);
  }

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
      <ChangePasswordForm onForgot={() => void signOut('/dang-nhap?tiep-tuc=/tai-khoan')} />
      <PushSettings />
      <ConsentRow />
      {contactable && (
        <>
          <button className="khach-action" onClick={() => setSheetOpen(true)} type="button">
            {t('contact.title')}
          </button>
          <ContactSheet branches={branches} onClose={() => setSheetOpen(false)} open={sheetOpen} />
        </>
      )}
      <p className="khach-note">{t('account.editViaSpa')}</p>
      {logoutFailed && <p role="alert">{t('account.logoutFailed')}</p>}
      <button
        className="khach-action"
        disabled={loggingOut}
        onClick={() => void signOut('/dang-nhap')}
        type="button"
      >
        {t(loggingOut ? 'account.loggingOut' : 'account.logout')}
      </button>
    </>
  );
}
