'use client';
// Notification settings of this device (S12-05b): one card, a click is the only thing that can
// open the browser permission prompt.
import { t } from '../lib/i18n';
import { usePushControl } from '../lib/portal/push';
import { PushGuide } from './push-guide';

export function PushSettings() {
  const { view, enable, disable, recheck, dismiss } = usePushControl();

  if (view === 'loading') {
    return (
      <div aria-label={t('guest.loading')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  }

  if (view.kind === 'blocked') {
    const screen =
      view.screen === 'android' || view.screen === 'desktop' || view.screen === 'ios_installed'
        ? 'unsupported'
        : view.screen;
    return (
      <section className="khach-card khach-push">
        <h2 className="khach-section-title">{t('push.title')}</h2>
        <PushGuide screen={screen} />
        {screen === 'denied' && (
          <button className="khach-action" onClick={recheck} type="button">
            {t('push.recheck')}
          </button>
        )}
      </section>
    );
  }

  const { subscribed, canEnable, pending, invite, notice } = view;
  return (
    <section className="khach-card khach-push">
      <h2 className="khach-section-title">{t(invite ? 'push.inviteTitle' : 'push.title')}</h2>
      <p>{t(invite ? 'push.inviteBody' : 'push.intro')}</p>
      <p>{t(subscribed ? 'push.on' : 'push.off')}</p>
      {!subscribed && <p>{t('push.body.ready')}</p>}
      <p className="khach-push-note">{t('push.privacyNote')}</p>
      {notice !== 'notConfigured' &&
        (subscribed ? (
          <button
            className="khach-action"
            disabled={pending !== null}
            onClick={disable}
            type="button"
          >
            {t(pending === 'disabling' ? 'push.disabling' : 'push.disable')}
          </button>
        ) : (
          <button
            className="khach-action"
            disabled={pending !== null || !canEnable}
            onClick={enable}
            type="button"
          >
            {t(pending === 'enabling' ? 'push.enabling' : 'push.enable')}
          </button>
        ))}
      {invite && !subscribed && (
        <button className="khach-install-later" onClick={dismiss} type="button">
          {t('push.later')}
        </button>
      )}
      <p role="status">{notice === null ? null : t(`push.${notice}`)}</p>
    </section>
  );
}
