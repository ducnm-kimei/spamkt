'use client';
// In-app calls of the staff app (S36-03; docs/plan/in-app-calling-spec.md), on every page for who has
// call.answer: rings for a customer, places a call from the inbox, holds the talking call. The
// server decides who won an answer and when a call is over; this only follows it. Only names are
// shown, never an id, a code or a phone number (invariant 7).
import { REALTIME_EVENTS, type StaffCall, type StaffCallSession } from '@spamkt/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Phone, PhoneOff, Volume2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { PLACE_CALL_EVENT } from '@/lib/calls/events';
import { startRing } from '@/lib/calls/ring';
import { joinCallRoom, requestMicrophone, type CallRoom, type MicError } from '@/lib/calls/room';
import { useRealtimeEvent, useRealtimeSync } from '@/lib/realtime/realtime-provider';

const CALLS_KEY = ['calls'] as const;
const ERRORS = [
  'CALL_UNAVAILABLE',
  'CALL_NOT_RINGING',
  'CALL_BUSY',
  'CALL_CUSTOMER_UNREACHABLE',
  'PERMISSION_DENIED',
] as const;
type CallList = { calls: StaffCall[] };
/** Keys of the `call` messages. */
type CallNotice =
  | 'busy'
  | 'noAnswer'
  | 'ended'
  | 'lost'
  | `mic.${MicError}`
  | `error.${(typeof ERRORS)[number] | 'NOT_FOUND' | 'connect' | 'generic'}`;

export function CallDock({ me }: Readonly<{ me: Me }>) {
  return can(me, 'call.answer') ? <Dock userId={me.user.id} /> : null;
}

/** The call this tab holds; `call` is null until the server answered. */
interface Held {
  readonly call: StaffCall | null;
  readonly connected: boolean;
  readonly audioBlocked: boolean;
}
interface Slot {
  callId: string | null;
  room: CallRoom | null;
}

function Dock({ userId }: Readonly<{ userId: string }>) {
  const t = useTranslations('call');
  const session = useAuthSession();
  const client = useQueryClient();
  const [held, setHeld] = useState<Held | null>(null);
  const [notice, setNotice] = useState<CallNotice | null>(null);
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  // Refs: every await below must see what happened meanwhile (hang up, unmount).
  const slot = useRef<Slot | null>(null);
  const generation = useRef(0);

  const calls = useQuery({
    queryKey: CALLS_KEY,
    queryFn: () => unwrap(session.api().GET('/calls')),
    // Realtime is the fast path; the poll covers a lost event and the ring timeout.
    refetchInterval: (query) => (query.state.data?.calls.length ? 3_000 : 20_000),
  });
  const refresh = useCallback(
    () => void client.invalidateQueries({ queryKey: CALLS_KEY }),
    [client],
  );
  useRealtimeEvent(REALTIME_EVENTS.callChanged, refresh);
  useRealtimeSync([REALTIME_EVENTS.callChanged], refresh);

  /** Drops the media and the held call of this tab; says nothing to the server. */
  const release = useCallback(() => {
    generation.current += 1;
    slot.current?.room?.leave();
    slot.current = null;
    setHeld(null);
  }, []);
  const end = useCallback(
    (id: string) => {
      void session
        .api()
        .POST('/calls/{id}/end', { params: { path: { id } } })
        .catch(() => undefined)
        .finally(refresh);
    },
    [refresh, session],
  );
  const hangUp = useCallback(() => {
    const id = slot.current?.callId;
    release();
    if (id) end(id);
  }, [end, release]);

  const enter = useCallback(
    async (open: () => Promise<StaffCallSession>, placing = false) => {
      if (slot.current) {
        setNotice('busy');
        return;
      }
      const mine = ++generation.current;
      const stale = () => generation.current !== mine;
      const holding: Slot = { callId: null, room: null };
      slot.current = holding;
      setNotice(null);
      setHeld({ call: null, connected: false, audioBlocked: false });
      const patch = (change: Partial<Held>) =>
        setHeld((value) => (value ? { ...value, ...change } : value));
      try {
        const microphone = await requestMicrophone();
        if (stale()) return;
        if (microphone) {
          release();
          setNotice(`mic.${microphone}`);
          return;
        }
        const { call, join } = await open();
        if (stale()) {
          end(call.id);
          return;
        }
        holding.callId = call.id;
        await client.cancelQueries({ queryKey: CALLS_KEY });
        if (stale()) return;
        client.setQueryData<CallList>(CALLS_KEY, (old) => ({
          calls: [...(old?.calls ?? []).filter((other) => other.id !== call.id), call],
        }));
        patch({ call });
        const room = await joinCallRoom(join, {
          connected: () => {
            if (!stale()) patch({ connected: true });
          },
          ended: (reason) => {
            if (stale()) return;
            // Another tab or device took over: the call itself goes on.
            if (reason === 'replaced') {
              release();
              return;
            }
            hangUp();
            if (reason === 'lost') setNotice('lost');
          },
          audioBlocked: (audioBlocked) => {
            if (!stale()) patch({ audioBlocked });
          },
        });
        if (stale()) room.leave();
        else holding.room = room;
      } catch (error) {
        if (stale()) return;
        const joining = holding.callId !== null;
        hangUp();
        const code = error instanceof ApiError ? error.code : undefined;
        const known =
          ERRORS.find((value) => value === code) ??
          (placing && code === 'NOT_FOUND' ? code : undefined);
        setNotice(`error.${known ?? (joining ? 'connect' : 'generic')}`);
        refresh();
      }
    },
    [client, end, hangUp, refresh, release],
  );

  const accept = (id: string) =>
    void enter(() =>
      unwrap(session.api().POST('/calls/{id}/accept', { params: { path: { id } } })),
    );

  useEffect(() => {
    const place = (event: Event) => {
      const conversationId = (event as CustomEvent<string>).detail;
      void enter(() => unwrap(session.api().POST('/calls', { body: { conversationId } })), true);
    };
    window.addEventListener(PLACE_CALL_EVENT, place);
    return () => window.removeEventListener(PLACE_CALL_EVENT, place);
  }, [enter, session]);

  // The held call left the list: closed on the server (refused, timed out, ended elsewhere). Read
  // from the cache, which already holds the new call when `held.call` is first set.
  useEffect(() => {
    const call = held?.call;
    if (!call) return;
    const list = client.getQueryData<CallList>(CALLS_KEY)?.calls;
    if (!list || list.some((other) => other.id === call.id)) return;
    release();
    setNotice(call.direction === 'outbound' && !held.connected ? 'noAnswer' : 'ended');
  }, [calls.data, client, held, release]);

  useEffect(
    () => () => {
      generation.current += 1;
      slot.current?.room?.leave();
      slot.current = null;
    },
    [],
  );

  const list = calls.data?.calls ?? [];
  // My own open call that this tab does not hold (a reload).
  const own = held
    ? undefined
    : list.find(
        (call) =>
          call.staffUserId === userId && (call.status === 'active' || call.status === 'ringing'),
      );
  const ringing =
    held || own
      ? undefined
      : list.find(
          (call) =>
            call.direction === 'inbound' &&
            call.status === 'ringing' &&
            !dismissed.includes(call.id),
        );
  const ringingId = ringing?.id;
  useEffect(() => (ringingId ? startRing() : undefined), [ringingId]);

  const shown = held?.call ?? ringing ?? own;
  if (!held && !shown && !notice) return null;

  const state = held
    ? held.connected
      ? t('talking')
      : held.call?.direction === 'outbound'
        ? t('dialing')
        : t('connecting')
    : own
      ? t('openCall')
      : null;

  return (
    <div
      role="region"
      aria-label={t('title')}
      className="fixed right-4 bottom-[calc(var(--app-bottom-offset,0px)+env(safe-area-inset-bottom)+1rem)] z-[60] flex w-[min(320px,calc(100vw-2rem))] flex-col gap-2 rounded-xl border border-line bg-surface-raised p-4 shadow-xl"
    >
      {held || shown ? (
        <>
          {ringing ? (
            <p role="alert" className="text-xs text-ink-muted">
              {t('incoming')}
            </p>
          ) : (
            <p className="text-xs text-ink-muted">{state}</p>
          )}
          {shown ? (
            <p className="truncate text-base font-semibold">
              {shown.customerName ?? t('unknownCustomer')}
            </p>
          ) : null}
          {held?.audioBlocked ? (
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => void slot.current?.room?.startAudio()}
            >
              <Volume2 aria-hidden="true" className="size-4" />
              {t('enableAudio')}
            </Button>
          ) : null}
          <div className="flex gap-2">
            {ringing ? (
              <>
                <Button className="min-h-11 flex-1" onClick={() => accept(ringing.id)}>
                  <Phone aria-hidden="true" className="size-4" />
                  {t('accept')}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-11 flex-1"
                  onClick={() => setDismissed((ids) => [...ids, ringing.id])}
                >
                  {t('dismiss')}
                </Button>
              </>
            ) : (
              <>
                {own?.status === 'active' ? (
                  <Button className="min-h-11 flex-1" onClick={() => accept(own.id)}>
                    <Phone aria-hidden="true" className="size-4" />
                    {t('rejoin')}
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  className="min-h-11 flex-1"
                  onClick={() => (own ? end(own.id) : hangUp())}
                >
                  <PhoneOff aria-hidden="true" className="size-4" />
                  {t('hangUp')}
                </Button>
              </>
            )}
          </div>
        </>
      ) : null}
      {notice ? (
        <>
          <p role="alert" className="text-sm">
            {t(notice)}
          </p>
          <Button variant="outline" className="min-h-11" onClick={() => setNotice(null)}>
            {t('close')}
          </Button>
        </>
      ) : null}
    </div>
  );
}
