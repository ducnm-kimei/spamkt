import { t } from '../lib/i18n';
import type { PushScreen } from '../lib/push/support';

type GuideScreen = Extract<
  PushScreen,
  'ios_install' | 'in_app' | 'denied' | 'unsupported' | 'insecure'
>;

export function PushGuide({ screen }: Readonly<{ screen: GuideScreen }>) {
  return (
    <>
      <p>{t(`push.body.${screen}`)}</p>
      {screen === 'ios_install' && (
        <>
          <ol className="khach-push-steps">
            <li>{t('push.steps.share')}</li>
            <li>{t('push.steps.add')}</li>
            <li>{t('push.steps.open')}</li>
          </ol>
          <p className="khach-push-note">{t('push.batteryWarning')}</p>
        </>
      )}
      {screen === 'denied' && (
        <>
          <p>{t('push.deniedHow.android')}</p>
          <p>{t('push.deniedHow.iphone')}</p>
          <p>{t('push.deniedHow.desktop')}</p>
        </>
      )}
    </>
  );
}
