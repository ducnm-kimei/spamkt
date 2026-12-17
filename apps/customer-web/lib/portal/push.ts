'use client';
// The push control of /khach/tai-khoan (S12-05b): maps the portal API to a's PushApi and drives
// the enable/disable flow. The browser is read only after mount, and the permission prompt is the
// first await of the tap that enables.
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createPushActions,
  readBrowserSubscribed,
  unsubscribeBrowser,
  type PushApi,
  type PushApiResult,
  type PushWorker,
} from '../push/device';
import {
  browserSupportEnv,
  detectPushSupport,
  isStandalone,
  pushInviteVisible,
  pushScreen,
  readPushDismissed,
  writePushDismissed,
  type PushScreen,
} from '../push/support';
import { ME_KEY } from './booking';
import { ApiError, call, callVoid, portalClient } from './public';

export const PUSH_STATUS_KEY = ['portal', 'me', 'push', 'status'] as const;

async function result(run: () => Promise<void>, notFoundIsOk: boolean): Promise<PushApiResult> {
  try {
    await run();
    return 'ok';
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401) return 'signed_out';
      if (notFoundIsOk && error.status === 404) return 'ok';
    }
    return 'failed';
  }
}

export interface PushStatus {
  subscribed: boolean;
  vapidPublicKey: string | null;
}

export function pushApi(fetchImpl?: typeof fetch): PushApi & {
  status(): Promise<PushStatus>;
} {
  return {
    status() {
      return call(() => portalClient(fetchImpl).GET('/portal/me/push-subscriptions'));
    },
    subscribe(body) {
      return result(
        () =>
          callVoid(() =>
            portalClient(fetchImpl).POST('/portal/me/push-subscriptions', {
              body: { subscription: body },
            }),
          ),
        false,
      );
    },
    remove() {
      return result(
        () => callVoid(() => portalClient(fetchImpl).DELETE('/portal/me/push-subscriptions')),
        false,
      );
    },
  };
}

export type PushNotice =
  'enabled' | 'disabled' | 'dismissed' | 'failed' | 'disableFailed' | 'notConfigured';

export type PushView =
  | 'loading'
  | { kind: 'blocked'; screen: PushScreen }
  | {
      kind: 'ready';
      subscribed: boolean;
      canEnable: boolean;
      pending: null | 'enabling' | 'disabling';
      invite: boolean;
      notice: PushNotice | null;
    };

interface BrowserState {
  readonly screen: PushScreen;
  readonly ok: boolean;
  readonly subscribed: boolean;
  readonly invite: boolean;
}

function readStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function usePushControl() {
  const queryClient = useQueryClient();
  const [browser, setBrowser] = useState<BrowserState | null>(null);
  const [pending, setPending] = useState<null | 'enabling' | 'disabling'>(null);
  const [notice, setNotice] = useState<PushNotice | null>(null);
  const actionsRef = useRef<ReturnType<typeof createPushActions> | null>(null);
  const readyRef = useRef<Promise<PushWorker> | undefined>(undefined);
  const apiRef = useRef(pushApi());

  const read = useCallback(async (): Promise<void> => {
    const env = browserSupportEnv();
    const support = detectPushSupport(env);
    const ready =
      env.navigator.serviceWorker === undefined
        ? undefined
        : (env.navigator.serviceWorker as { ready: Promise<PushWorker> }).ready;
    readyRef.current = ready;
    if (support.ok && env.Notification && ready) {
      actionsRef.current = createPushActions({
        Notification: env.Notification as typeof Notification,
        ready,
        api: apiRef.current,
      });
    }
    const subscribed =
      support.ok && env.Notification && ready
        ? await readBrowserSubscribed({
            Notification: env.Notification as typeof Notification,
            ready,
          })
        : false;
    const now = Date.now();
    const storage = readStorage();
    setBrowser({
      screen: pushScreen(env),
      ok: support.ok,
      subscribed,
      invite: pushInviteVisible({
        standalone: isStandalone(env),
        support,
        permission: env.Notification?.permission ?? 'default',
        dismissedAt: storage === null ? null : readPushDismissed(storage, now),
        now,
      }),
    });
  }, []);

  useEffect(() => {
    void read();
  }, [read]);

  const status = useQuery({
    queryKey: PUSH_STATUS_KEY,
    enabled: browser?.ok === true,
    queryFn: () => apiRef.current.status(),
    retry: false,
  });
  const key = status.data?.vapidPublicKey ?? null;
  const keyMissing = status.isSuccess && key === null;

  // The server is the source of truth for this session; mirror a successful write into the cache.
  const setServerSubscribed = useCallback(
    (subscribed: boolean): void => {
      queryClient.setQueryData<PushStatus>(PUSH_STATUS_KEY, (old) =>
        old === undefined ? old : { ...old, subscribed },
      );
    },
    [queryClient],
  );

  const signedOut = useCallback(async () => {
    await unsubscribeBrowser(readyRef.current);
    await queryClient.resetQueries({ queryKey: ME_KEY });
  }, [queryClient]);

  const enable = useCallback((): void => {
    const actions = actionsRef.current;
    if (actions === null || key === null || pending !== null) return;
    setPending('enabling');
    setNotice(null);
    // No await before actions.enable: the permission prompt must be the first await of the tap.
    void actions.enable(key).then(async (outcome) => {
      if (outcome === 'enabled') {
        setServerSubscribed(true);
        setBrowser((b) => (b === null ? b : { ...b, subscribed: true, invite: false }));
        setNotice('enabled');
      } else if (outcome === 'permission_denied') {
        await read();
      } else if (outcome === 'permission_dismissed') {
        setNotice('dismissed');
      } else if (outcome === 'not_configured') {
        setNotice('notConfigured');
      } else if (outcome === 'signed_out') {
        await signedOut();
      } else {
        setNotice('failed');
      }
      setPending(null);
    });
  }, [key, pending, read, signedOut, setServerSubscribed]);

  const disable = useCallback((): void => {
    const actions = actionsRef.current;
    if (actions === null || pending !== null) return;
    setPending('disabling');
    setNotice(null);
    void actions.disable().then(async (outcome) => {
      if (outcome === 'disabled') {
        setServerSubscribed(false);
        setBrowser((b) => (b === null ? b : { ...b, subscribed: false }));
        setNotice('disabled');
      } else {
        if (outcome === 'signed_out') await signedOut();
        setNotice('disableFailed');
      }
      setPending(null);
    });
  }, [pending, signedOut, setServerSubscribed]);

  const dismiss = useCallback((): void => {
    const storage = readStorage();
    if (storage !== null) writePushDismissed(storage, Date.now());
    setBrowser((b) => (b === null ? b : { ...b, invite: false }));
    setNotice(null);
  }, []);

  const recheck = useCallback((): void => {
    setNotice(null);
    void read();
  }, [read]);

  let view: PushView;
  if (browser === null) view = 'loading';
  else if (!browser.ok) view = { kind: 'blocked', screen: browser.screen };
  else
    view = {
      kind: 'ready',
      subscribed: browser.subscribed && status.data?.subscribed === true,
      canEnable: key !== null && !keyMissing,
      pending,
      invite: browser.invite,
      notice: notice ?? (keyMissing ? 'notConfigured' : null),
    };
  return { view, enable, disable, recheck, dismiss };
}
