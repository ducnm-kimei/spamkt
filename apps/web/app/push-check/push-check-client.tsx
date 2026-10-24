'use client';
// Interactive part of /push-check (S0-11f). PushCheckView renders a given state and is what tests
// render; PushCheckClient binds it to useDevPush. Once the browser is checked the buttons stay
// mounted and use aria-disabled rather than disabled (while an action runs, or when push becomes
// unavailable, e.g. a refused prompt), so keyboard focus stays on the button that was pressed.
import { useState } from 'react';
import { useFormatter, useMessages, useTranslations } from 'use-intl';
import { type DevPushState, useDevPush } from '../../lib/use-dev-push';

type Translate = ReturnType<typeof useTranslations<'pushCheck'>>;

export interface PushCheckViewProps {
  readonly state: DevPushState;
  /** The server has a VAPID public key (push is configured). */
  readonly configured: boolean;
  /** Show that the test notification was tapped (until the next action). */
  readonly opened: boolean;
  /** "Send test" was pressed without a registration (the tap reload, an older subscription). */
  readonly needsRegistration?: boolean;
  readonly onRegister: () => void;
  readonly onTest: () => void;
}

const button =
  'rounded-lg px-4 py-2 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-brand aria-disabled:cursor-not-allowed aria-disabled:opacity-60';

/** The live status line: the latest outcome, else what the page knows so far. */
function statusText(t: Translate, { state, configured, needsRegistration }: PushCheckViewProps) {
  if (needsRegistration) return t('needsRegistration');
  if (state.outcome) return t(`outcome.${state.outcome}`);
  if (!configured) return t('notConfigured');
  if (!state.support) return t('checking');
  if (!state.support.ok) return t(`support.${state.support.reason}`);
  return state.existing ? t('existing') : t('support.ok');
}

export function PushCheckView(props: PushCheckViewProps) {
  const { state, configured, opened, onRegister, onTest } = props;
  const usable = configured && state.support?.ok === true;
  const busy = state.pending !== undefined;
  const t = useTranslations('pushCheck');
  const format = useFormatter();
  // In the provider's time zone, Asia/Ho_Chi_Minh (lib/i18n.ts).
  const expiresAt =
    state.registration &&
    format.dateTime(new Date(state.registration.expiresAt), {
      hour: '2-digit',
      minute: '2-digit',
      day: 'numeric',
      month: 'numeric',
      year: 'numeric',
    });
  const { android, ios, desktop } = useMessages().pushCheck.guide;
  const guides = [android, ios, desktop];

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-4 py-12">
      <header className="flex flex-col gap-3">
        <p>
          <span className="inline-flex rounded-full border border-line px-3 py-1 text-sm text-ink-muted">
            {t('badge')}
          </span>
        </p>
        <h1 className="text-3xl font-bold text-balance">{t('title')}</h1>
        <p className="text-lg text-ink-muted">{t('lead')}</p>
      </header>

      {opened && (
        <p className="rounded-lg border border-brand bg-surface-raised px-4 py-3 font-medium">
          {t('opened')}
        </p>
      )}

      <section className="flex flex-col gap-4 rounded-lg border border-line bg-surface-raised p-4">
        <p role="status" aria-live="polite" className="min-h-12">
          {statusText(t, props)}
        </p>
        {expiresAt && (
          <p className="text-sm text-ink-muted">{t('registeredUntil', { time: expiresAt })}</p>
        )}
        {configured && state.support && (
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              aria-disabled={!usable || busy}
              onClick={usable ? onRegister : undefined}
              className={`${button} bg-brand text-brand-ink`}
            >
              {state.pending === 'register' ? t('actions.registering') : t('actions.register')}
            </button>
            <button
              type="button"
              aria-disabled={!usable || busy || !state.registration}
              onClick={usable ? onTest : undefined}
              className={`${button} border border-line text-ink`}
            >
              {state.pending === 'test' ? t('actions.testing') : t('actions.test')}
            </button>
          </div>
        )}
        <p className="text-sm text-ink-muted">{t('warning')}</p>
      </section>

      <section aria-labelledby="push-guide" className="flex flex-col gap-4">
        <h2 id="push-guide" className="text-xl font-semibold">
          {t('guide.title')}
        </h2>
        {guides.map((guide) => (
          <div key={guide.title} className="rounded-lg border border-line px-4 py-3">
            <h3 className="font-semibold">{guide.title}</h3>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-ink-muted">
              {guide.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        ))}
      </section>
    </main>
  );
}

export function PushCheckClient({ publicKey, opened }: { publicKey?: string; opened: boolean }) {
  const { state, register, sendTest } = useDevPush(publicKey);
  const [acted, setActed] = useState(false);
  const [needsRegistration, setNeedsRegistration] = useState(false);
  /** Runs synchronously in the click: register() must request permission inside the tap. */
  const press = (action: () => void, missing = false) => {
    if (state.pending) return;
    setActed(true);
    setNeedsRegistration(missing);
    if (!missing) action();
  };
  return (
    <PushCheckView
      state={state}
      configured={publicKey !== undefined}
      opened={opened && !acted}
      needsRegistration={needsRegistration}
      onRegister={() => press(register)}
      onTest={() => press(sendTest, !state.registration)}
    />
  );
}
