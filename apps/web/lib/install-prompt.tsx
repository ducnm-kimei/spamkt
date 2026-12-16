'use client';
// The browser's deferred install prompt, caught once at the root because `beforeinstallprompt`
// can fire before a settings page mounts. Held in memory only, never in storage; the card opens
// it only from a user gesture after the user confirms in the app dialog.
import { useEffect, useSyncExternalStore } from 'react';

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface InstallPromptState {
  readonly event: BeforeInstallPromptEvent | null;
  readonly installed: boolean;
}

const INITIAL: InstallPromptState = { event: null, installed: false };
let promptState: InstallPromptState = INITIAL;
const promptListeners = new Set<() => void>();

function setPromptState(next: InstallPromptState): void {
  if (next.event === promptState.event && next.installed === promptState.installed) return;
  promptState = next;
  for (const listener of promptListeners) listener();
}

export const installPromptStore = {
  get: (): InstallPromptState => promptState,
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

export function useInstallPrompt(): InstallPromptState {
  return useSyncExternalStore(installPromptStore.subscribe, installPromptStore.get, () => INITIAL);
}

/** Mounted once in the root layout; renders nothing. */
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
