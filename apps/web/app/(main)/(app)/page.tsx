import { translator as t } from '../../../lib/i18n.server';

// Server component: a static placeholder until the S0 login and chat screens land.
export default function HomePage() {
  const features = t.raw('home.features') as readonly string[];
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-6 px-4 py-12">
      <p className="text-sm font-semibold tracking-wide text-brand uppercase">
        {t('home.eyebrow')}
      </p>
      <h1 className="text-3xl font-bold text-balance sm:text-4xl">{t('home.title')}</h1>
      <p className="text-lg text-ink-muted">{t('home.lead')}</p>
      <ul className="grid gap-3 sm:grid-cols-2">
        {features.map((feature) => (
          <li key={feature} className="rounded-lg border border-line bg-surface-raised px-4 py-3">
            {feature}
          </li>
        ))}
      </ul>
      <p>
        <span className="inline-flex rounded-full bg-brand px-3 py-1 text-sm font-medium text-brand-ink">
          {t('home.status')}
        </span>
      </p>
    </main>
  );
}
