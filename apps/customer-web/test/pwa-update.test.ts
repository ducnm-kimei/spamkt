import { afterEach, expect, it, vi } from 'vitest';
import { applyUpdate, startServiceWorker, waitingStore } from '../lib/pwa-registration';

// Same literal as sw/worker.ts SKIP_WAITING (pinned in service-worker.test.ts); the page bundle must not import the worker.
const SKIP_WAITING = 'SKIP_WAITING';

function fakeWorker(state: ServiceWorkerState = 'installing') {
  return Object.assign(new EventTarget(), { state, postMessage: vi.fn() });
}
type FakeWorker = ReturnType<typeof fakeWorker>;

function fakeRegistration(waiting: FakeWorker | null) {
  return Object.assign(new EventTarget(), {
    update: vi.fn().mockResolvedValue(undefined),
    waiting,
    installing: null as FakeWorker | null,
  });
}

function environment({
  controller = {} as object | null,
  waiting = null as FakeWorker | null,
  registration = fakeRegistration(waiting),
} = {}) {
  const register = vi.fn().mockResolvedValue(registration);
  const serviceWorker = Object.assign(new EventTarget(), { register, controller });
  const document = Object.assign(new EventTarget(), {
    readyState: 'complete' as const,
    visibilityState: 'visible' as const,
  });
  return {
    env: { navigator: { serviceWorker }, document, window: new EventTarget() },
    registration,
  } as never as {
    env: Parameters<typeof startServiceWorker>[0];
    registration: typeof registration;
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(() => waitingStore.set(null));

it('reports a worker already waiting when the page is controlled', async () => {
  const waiting = fakeWorker('installed');
  const onUpdate = vi.fn();
  const { env } = environment({ waiting });
  startServiceWorker(env, { onUpdate });
  await settle();
  expect(onUpdate.mock.calls).toEqual([[waiting]]);
});
it('stays quiet on the first install (no controller yet)', async () => {
  const onUpdate = vi.fn();
  const { env, registration } = environment({ controller: null, waiting: fakeWorker('installed') });
  startServiceWorker(env, { onUpdate });
  await settle();
  const installing = fakeWorker();
  registration.installing = installing;
  registration.dispatchEvent(new Event('updatefound'));
  installing.state = 'installed';
  installing.dispatchEvent(new Event('statechange'));
  expect(onUpdate).not.toHaveBeenCalled();
});
it('reports a new worker once it reaches installed while controlled', async () => {
  const onUpdate = vi.fn();
  const { env, registration } = environment();
  startServiceWorker(env, { onUpdate });
  await settle();
  const installing = fakeWorker();
  registration.installing = installing;
  registration.dispatchEvent(new Event('updatefound'));
  installing.dispatchEvent(new Event('statechange'));
  expect(onUpdate).not.toHaveBeenCalled();
  installing.state = 'installed';
  installing.dispatchEvent(new Event('statechange'));
  installing.dispatchEvent(new Event('statechange'));
  expect(onUpdate.mock.calls).toEqual([[installing]]);
});
it('stops watching for updates after cleanup', async () => {
  const onUpdate = vi.fn();
  const { env, registration } = environment();
  const stop = startServiceWorker(env, { onUpdate });
  await settle();
  stop();
  const installing = fakeWorker('installed');
  registration.installing = installing;
  registration.dispatchEvent(new Event('updatefound'));
  installing.dispatchEvent(new Event('statechange'));
  expect(onUpdate).not.toHaveBeenCalled();
});
it('asks the waiting worker to activate and reloads exactly once on controllerchange', () => {
  const worker = fakeWorker('installed');
  const serviceWorker = new EventTarget();
  const reload = vi.fn();
  applyUpdate(worker as never, { window: { location: { reload }, navigator: { serviceWorker } } });
  expect(worker.postMessage.mock.calls).toEqual([[{ type: SKIP_WAITING }]]);
  expect(reload).not.toHaveBeenCalled();
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(reload).toHaveBeenCalledOnce();
});
it('clears the waiting worker in another tab once a new controller takes over, without reloading it', async () => {
  const waiting = fakeWorker('installed');
  // Two tabs of the same origin: separate containers, one shared registration and worker.
  const tabA = environment({ waiting });
  const tabB = environment({ registration: tabA.registration });
  const onUpdateA = vi.fn();
  const onUpdateB = vi.fn();
  startServiceWorker(tabA.env, { onUpdate: onUpdateA });
  startServiceWorker(tabB.env, { onUpdate: onUpdateB });
  await settle();
  expect(onUpdateB.mock.calls).toEqual([[waiting]]);
  const reloadA = vi.fn();
  const containerA = tabA.env.navigator.serviceWorker as never as EventTarget;
  const containerB = tabB.env.navigator.serviceWorker as never as EventTarget;
  applyUpdate(waiting as never, {
    window: { location: { reload: reloadA }, navigator: { serviceWorker: containerA } },
  });
  waiting.state = 'activated';
  containerA.dispatchEvent(new Event('controllerchange'));
  containerB.dispatchEvent(new Event('controllerchange'));
  expect(reloadA).toHaveBeenCalledOnce();
  expect(onUpdateB.mock.calls.at(-1)).toEqual([null]);
  expect(onUpdateA.mock.calls.at(-1)).toEqual([null]);
});
it('clears the waiting worker when it activates or turns redundant, and only that worker', async () => {
  const first = fakeWorker('installed');
  const onUpdate = vi.fn();
  const { env, registration } = environment({ waiting: first });
  startServiceWorker(env, { onUpdate });
  await settle();
  first.state = 'redundant';
  first.dispatchEvent(new Event('statechange'));
  expect(onUpdate.mock.calls).toEqual([[first], [null]]);
  const second = fakeWorker();
  registration.installing = second;
  registration.dispatchEvent(new Event('updatefound'));
  second.state = 'installed';
  second.dispatchEvent(new Event('statechange'));
  first.dispatchEvent(new Event('statechange'));
  expect(onUpdate.mock.calls).toEqual([[first], [null], [second]]);
  second.state = 'activated';
  second.dispatchEvent(new Event('statechange'));
  expect(onUpdate.mock.calls).toEqual([[first], [null], [second], [null]]);
});
it('does not clear on controllerchange when the page started uncontrolled, and drops listeners on cleanup', async () => {
  const onUpdate = vi.fn();
  const uncontrolled = environment({ controller: null });
  startServiceWorker(uncontrolled.env, { onUpdate });
  await settle();
  (uncontrolled.env.navigator.serviceWorker as never as EventTarget).dispatchEvent(
    new Event('controllerchange'),
  );
  expect(onUpdate).not.toHaveBeenCalled();
  const waiting = fakeWorker('installed');
  const controlled = environment({ waiting });
  const stop = startServiceWorker(controlled.env, { onUpdate });
  await settle();
  stop();
  (controlled.env.navigator.serviceWorker as never as EventTarget).dispatchEvent(
    new Event('controllerchange'),
  );
  waiting.state = 'redundant';
  waiting.dispatchEvent(new Event('statechange'));
  expect(onUpdate.mock.calls).toEqual([[waiting]]);
});
it('publishes the waiting worker through a subscribable store', () => {
  const listener = vi.fn();
  const unsubscribe = waitingStore.subscribe(listener);
  const worker = fakeWorker('installed') as never as ServiceWorker;
  waitingStore.set(worker);
  expect(waitingStore.get()).toBe(worker);
  expect(listener).toHaveBeenCalledOnce();
  unsubscribe();
  waitingStore.set(null);
  expect(listener).toHaveBeenCalledOnce();
});
