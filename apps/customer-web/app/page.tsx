import { t } from '../lib/i18n';

export default function Home() {
  return (
    <main id="noi-dung">
      <h1>{t('tabs.home')}</h1>
      <section role="status">
        <p>
          <strong>{t('unavailable.title')}</strong>
        </p>
        <p>{t('unavailable.body')}</p>
      </section>
    </main>
  );
}
