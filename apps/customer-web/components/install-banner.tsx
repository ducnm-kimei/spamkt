'use client';
// The install invitation on the home page (S10-05h). Chromium's own prompt is deferred and opened
// only when the customer presses "Cài app"; iPhone gets the Share › Add to Home Screen steps; the
// Zalo/Facebook web views, which cannot install, get "open in a browser" and a copy-link button.
// It never asks for notification permission or a login, and stores only the "Để sau" time mark.
import { Share } from 'lucide-react';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { t } from '../lib/i18n';
import { installMode, readDismissed, writeDismissed, type InstallMode } from '../lib/install';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

interface PromptState {
  readonly event: BeforeInstallPromptEvent | null;
  readonly installed: boolean;
}

const INITIAL: PromptState = { event: null, installed: false };
let promptState: PromptState = INITIAL;
const promptListeners = new Set<() => void>();

function setPromptState(next: PromptState): void {
  if (next.event === promptState.event && next.installed === promptState.installed) return;
  promptState = next;
  for (const listener of promptListeners) listener();
}

/** The deferred browser install prompt; in memory only, never in storage. */
export const installPromptStore = {
  get: (): PromptState => promptState,
  subscribe(listener: () => void): () => void {
    promptListeners.add(listener);
    return () => {
      promptListeners.delete(listener);
    };
  },
  hold(event: BeforeInstallPromptEvent): void {
    setPromptState({ event, installed: promptState.installed });
  },
  /** The prompt was used; the browser fires a new event if it may be offered again. */
  release(event: BeforeInstallPromptEvent): void {
    if (promptState.event === event) setPromptState({ ...promptState, event: null });
  },
  markInstalled(): void {
    setPromptState({ event: null, installed: true });
  },
  reset(): void {
    setPromptState(INITIAL);
  },
};

/**
 * Mounted once in the root layout: `beforeinstallprompt` can fire before the home content loads,
 * so the event is caught app-wide and held until the banner offers it.
 */
export function InstallPromptListener() {
  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      installPromptStore.hold(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => installPromptStore.markInstalled();
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);
  return null;
}

function localStore(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isStandalone(): boolean {
  // jsdom and some web views have no matchMedia.
  const standaloneQuery =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  return standaloneQuery || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

type CopyState = { kind: 'idle' } | { kind: 'copied' } | { kind: 'failed'; link: string };

export function InstallBanner() {
  const { event, installed } = useSyncExternalStore(
    installPromptStore.subscribe,
    installPromptStore.get,
    () => INITIAL,
  );
  // Null on the server and the first client render, so hydration matches; the browser is read in
  // the effect below.
  const [mode, setMode] = useState<InstallMode | null>(null);
  const [hidden, setHidden] = useState(false);
  const [copy, setCopy] = useState<CopyState>({ kind: 'idle' });
  const titleId = useId();

  useEffect(() => {
    if (installed) {
      setMode('none');
      return;
    }
    const now = Date.now();
    const storage = localStore();
    setMode(
      installMode({
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        maxTouchPoints: navigator.maxTouchPoints,
        standalone: isStandalone(),
        hasPrompt: event !== null,
        dismissedAt: storage === null ? null : readDismissed(storage, now),
        now,
      }),
    );
  }, [event, installed]);

  if (hidden || mode === null || mode === 'none') return null;

  const dismiss = () => {
    const storage = localStore();
    if (storage !== null) writeDismissed(storage, Date.now());
    setHidden(true);
  };

  const install = async () => {
    if (event === null) return;
    installPromptStore.release(event);
    try {
      await event.prompt();
      const choice = await event.userChoice;
      if (choice.outcome === 'dismissed') {
        const storage = localStore();
        if (storage !== null) writeDismissed(storage, Date.now());
      }
    } catch {
      // The prompt was already used or refused by the browser: nothing more to offer now.
    }
    setHidden(true);
  };

  const copyLink = async () => {
    const link = `${window.location.origin}/khach/`;
    try {
      await navigator.clipboard.writeText(link);
      setCopy({ kind: 'copied' });
    } catch {
      setCopy({ kind: 'failed', link });
    }
  };

  return (
    <section aria-labelledby={titleId} className="khach-card khach-install">
      <h2 className="khach-install-title" id={titleId}>
        {t('install.title')}
      </h2>
      {mode === 'ios' && (
        <p className="khach-install-hint">
          <Share aria-hidden="true" size={18} />
          <span>{t('install.ios')}</span>
        </p>
      )}
      {mode === 'in-app' && <p>{t('install.inApp')}</p>}
      <div className="khach-install-actions">
        {mode === 'chromium' && (
          <button className="khach-action" onClick={() => void install()} type="button">
            {t('install.install')}
          </button>
        )}
        {mode === 'in-app' && (
          <button className="khach-action" onClick={() => void copyLink()} type="button">
            {t('install.copy')}
          </button>
        )}
        <button className="khach-install-later" onClick={dismiss} type="button">
          {t('install.later')}
        </button>
      </div>
      {mode === 'in-app' && (
        <p aria-live="polite">
          {copy.kind === 'copied'
            ? t('install.copied')
            : copy.kind === 'failed'
              ? t('install.copyFailed', { link: copy.link })
              : null}
        </p>
      )}
    </section>
  );
}
