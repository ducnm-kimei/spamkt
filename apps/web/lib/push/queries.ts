'use client';
// S3-19c (US-PUSH-02, -08, -09; brainstorm §3.4; invariants 2, 7): the push API calls (only
// through session.api()) and this browser's push state. Browser objects are read in effects and
// handlers only (server rendering has no window); the permission prompt only ever comes from
// enable(), which a tap calls. The API checks every call again (tenant.settings for privacy).
import type { NotificationSettings, PushDevice } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { unwrap } from '../api/client';
import { useAuthSession, useAuthStatus } from '../auth/auth-provider';
import { onboardingScreen, type OnboardingScreen } from '../push-support';
import { TENANT_KEY } from '../tenant/queries';
import {
  enablePush,
  removeDevice,
  sendTestPush,
  type DeviceEnv,
  type PushEnv,
  type PushWorker,
} from './device';

export const PUSH_KEYS = {
  devices: ['push', 'devices'] as const,
  settings: ['push', 'settings'] as const,
};

export function usePushDevices() {
  const session = useAuthSession();
  const status = useAuthStatus();
  return useQuery({
    queryKey: PUSH_KEYS.devices,
    queryFn: () => unwrap(session.api().GET('/push/subscriptions')),
    enabled: status === 'authenticated',
    staleTime: 0,
  });
}

export function usePushSettings() {
  const session = useAuthSession();
  const status = useAuthStatus();
  return useQuery({
    queryKey: PUSH_KEYS.settings,
    queryFn: () => unwrap(session.api().GET('/push/settings')),
    enabled: status === 'authenticated',
  });
}

/** Saves the whole settings object; the answer becomes the cache. Errors are the caller's. */
export function useSavePushSettings() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: NotificationSettings) =>
      unwrap(session.api().PUT('/push/settings', { body })),
    onSuccess: (saved) => client.setQueryData(PUSH_KEYS.settings, saved),
  });
}

export function useSetPushPrivacy() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (pushPrivacy: boolean) =>
      unwrap(session.api().PATCH('/tenant', { body: { pushPrivacy } })),
    onSuccess: () => client.invalidateQueries({ queryKey: TENANT_KEY }),
  });
}

export type BrowserPushPending = 'enable' | 'remove' | 'test';

export interface BrowserPushState {
  /** null until mounted: the server renders without browser objects. */
  readonly screen: OnboardingScreen | null;
  /** This browser holds a push subscription; undefined while unknown (no service worker yet). */
  readonly subscribed: boolean | undefined;
  readonly pending?: BrowserPushPending;
}

/** Whether the browser holds a subscription now; undefined when the worker is not ready. */
function readSubscribed(ready: Promise<PushWorker> | undefined): Promise<boolean | undefined> {
  if (!ready) return Promise.resolve(undefined);
  return ready
    .then((worker) => worker.pushManager.getSubscription())
    .then((subscription) => subscription !== null)
    .catch(() => undefined);
}

export function useBrowserPush() {
  const session = useAuthSession();
  const client = useQueryClient();
  const [state, setState] = useState<BrowserPushState>({ screen: null, subscribed: undefined });
  const ready = useRef<Promise<PushWorker> | undefined>(undefined);
  /** One action at a time (a ref: a second tap can arrive before React re-renders). */
  const busy = useRef(false);

  const refreshSubscribed = () =>
    void readSubscribed(ready.current).then(
      (subscribed) => subscribed !== undefined && setState((s) => ({ ...s, subscribed })),
    );

  useEffect(() => {
    setState((s) => ({ ...s, screen: onboardingScreen(window) }));
    ready.current = navigator.serviceWorker?.ready;
    let live = true;
    void readSubscribed(ready.current).then(
      (subscribed) => live && setState((s) => ({ ...s, subscribed })),
    );
    return () => {
      live = false;
    };
  }, []);

  /** Starts `action` synchronously (enable's prompt stays in the tap) and settles the state. */
  function run<T>(pending: BrowserPushPending, action: () => Promise<T>): Promise<T | undefined> {
    if (busy.current) return Promise.resolve(undefined);
    busy.current = true;
    let running: Promise<T>;
    try {
      running = action();
    } catch (error) {
      busy.current = false;
      return Promise.reject(error);
    }
    setState((s) => ({ ...s, pending }));
    return running.finally(() => {
      busy.current = false;
      setState((s) => ({ ...s, pending: undefined, screen: onboardingScreen(window) }));
      void client.invalidateQueries({ queryKey: PUSH_KEYS.devices });
      refreshSubscribed();
    });
  }

  const deviceEnv = (): DeviceEnv => {
    ready.current ??= navigator.serviceWorker?.ready;
    return { api: session.api(), ready: ready.current };
  };

  return {
    state,
    enable: (publicKey: string) => {
      const env = deviceEnv();
      if (!env.ready || typeof Notification === 'undefined') {
        return Promise.resolve({ outcome: 'failed' as const });
      }
      const pushEnv: PushEnv = { Notification, ready: env.ready, api: env.api };
      return run('enable', () => enablePush(pushEnv, publicKey));
    },
    remove: (device: Pick<PushDevice, 'id' | 'current'>) =>
      run('remove', () => removeDevice(deviceEnv(), device)),
    test: (device: Pick<PushDevice, 'id' | 'current'>) =>
      run('test', () => sendTestPush(deviceEnv(), device)),
    /** Reads the screen again (after the user changed a browser setting); never prompts. */
    recheck: () => setState((s) => ({ ...s, screen: onboardingScreen(window) })),
  };
}
