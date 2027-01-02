'use client';
// The hotline of the customer app (S36-03; docs/plan/in-app-calling-spec.md): a floating button that
// calls a branch, and the box that rings and talks while the app is open. Only a signed-in customer
// gets it. The server decides when a call is over; this only follows it. Error bodies never show.
import {
  CALL_ERROR_CODES,
  CALL_RING_SECONDS,
  CALL_WAIT_SECONDS,
  PORTAL_ERROR_CODES,
  type CustomerCall,
  type StartedCall,
} from '@spamkt/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Phone, PhoneOff, Volume2 } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { startRing } from '../lib/calls/ring';
import { joinCallRoom, requestMicrophone, type CallRoom, type MicError } from '../lib/calls/room';
import { t } from '../lib/i18n';
import { ME_KEY, isUnauthenticated, useMe } from '../lib/portal/booking';
import {
  CALL_KEY,
  acceptCall,
  currentCall,
  endCall,
  getCall,
  startCall,
} from '../lib/portal/calls';
import {
  ApiError,
  NETWORK_ERROR,
  usePublicBranches,
  type PublicBranch,
} from '../lib/portal/public';

export function CallHotline() {
  // Signing out removes the queries and changes page without telling a mounted observer: render
  // again on every page, so useMe looks the account up anew.
  usePathname();
  const me = useMe();
  if (!me.data || isUnauthenticated(me.error)) return null;
  return <Hotline />;
}

/** A call not connected this long after it is set up (or ringing this long) is given up here too:
 * a hidden tab may never learn that the server closed it. */
const DEADLINE_MS = (CALL_RING_SECONDS + 10) * 1_000;
/** A `waiting` call is closed by the server; this is only for a tab that never hears it. */
const WAIT_DEADLINE_MS = (CALL_WAIT_SECONDS + CALL_RING_SECONDS + 10) * 1_000;

/** Keys under `call` of the messages. */
type Notice =
  | 'busy'
  | 'noBranch'
  | 'noAnswer'
  | 'callback'
  | 'ended'
  | 'lost'
  | `mic.${MicError}`
  | `error.${'unavailable' | 'rateLimited' | 'notRinging' | 'branchGone' | 'network' | 'connect' | 'generic'}`;

function noticeOf(error: unknown, joining: boolean, placing: boolean): Notice {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === CALL_ERROR_CODES.CALL_UNAVAILABLE) return 'error.unavailable';
  if (code === CALL_ERROR_CODES.CALL_RATE_LIMITED) return 'error.rateLimited';
  if (code === CALL_ERROR_CODES.CALL_NOT_RINGING) return 'error.notRinging';
  if (code === 'NOT_FOUND' && placing) return 'error.branchGone';
  if (code === NETWORK_ERROR) return 'error.network';
  return joining ? 'error.connect' : 'error.generic';
}

/** The call this tab holds; `call` is null until the server answered. */
interface Held {
  readonly call: CustomerCall | null;
  readonly connected: boolean;
  readonly audioBlocked: boolean;
}
interface Slot {
  callId: string | null;
  room: CallRoom | null;
  /** Aborted when this tab drops the call, also while the room is still joining. */
  readonly dropped: AbortController;
  /** This tab placed the call (not answered or rejoined). */
  readonly placing: boolean;
}
type Current = { call: CustomerCall | null };

function Hotline() {
  const client = useQueryClient();
  const [held, setHeld] = useState<Held | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [choosing, setChoosing] = useState(false);
  /** An incoming ring given up by the deadline. */
  const [expired, setExpired] = useState<string | null>(null);
  // Refs: every await below must see what happened meanwhile (hang up, unmount).
  const slot = useRef<Slot | null>(null);
  const generation = useRef(0);
  const pressing = useRef(false);

  const signedOut = useCallback(
    (error: unknown) => {
      if (isUnauthenticated(error)) void client.resetQueries({ queryKey: ME_KEY });
    },
    [client],
  );
  const current = useQuery({
    queryKey: CALL_KEY,
    queryFn: currentCall,
    retry: false,
    refetchInterval: (query) => {
      const { error } = query.state;
      const closed =
        error instanceof ApiError && error.code === PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE;
      return closed ? false : 2_000;
    },
    // A held or open call must be followed in a hidden tab too: it holds the microphone or rings.
    refetchIntervalInBackground:
      held !== null || Boolean(client.getQueryData<Current>(CALL_KEY)?.call),
  });
  useEffect(() => signedOut(current.error), [current.error, signedOut]);
  const branches = usePublicBranches(true);

  /** Drops the media and the held call of this tab; says nothing to the server. */
  const release = useCallback(() => {
    generation.current += 1;
    slot.current?.dropped.abort();
    slot.current?.room?.leave();
    slot.current = null;
    setHeld(null);
  }, []);
  const end = useCallback(
    async (id: string) => {
      // Stops the ring and the box at once; the next poll brings the call back if this fails.
      await client.cancelQueries({ queryKey: CALL_KEY });
      client.setQueryData<Current>(CALL_KEY, (old) =>
        old?.call?.id === id ? { call: null } : old,
      );
      try {
        await endCall(id);
      } catch (error) {
        signedOut(error);
      }
      await client.invalidateQueries({ queryKey: CALL_KEY });
    },
    [client, signedOut],
  );
  const hangUp = useCallback(() => {
    const id = slot.current?.callId;
    release();
    if (id) void end(id);
  }, [end, release]);

  const enter = useCallback(
    async (open: () => Promise<StartedCall>, placing = false) => {
      if (slot.current) {
        setNotice('busy');
        return;
      }
      const mine = ++generation.current;
      const stale = () => generation.current !== mine;
      const holding: Slot = {
        callId: null,
        room: null,
        dropped: new AbortController(),
        placing,
      };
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
          void end(call.id);
          return;
        }
        // The queue is full: the spa calls back, there is no room to join.
        if (join === null) {
          release();
          setNotice('callback');
          void client.invalidateQueries({ queryKey: CALL_KEY });
          return;
        }
        holding.callId = call.id;
        await client.cancelQueries({ queryKey: CALL_KEY });
        if (stale()) return;
        client.setQueryData<Current>(CALL_KEY, { call });
        patch({ call });
        const room = await joinCallRoom(
          join,
          {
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
          },
          holding.dropped.signal,
        );
        if (stale()) room.leave();
        else holding.room = room;
      } catch (error) {
        signedOut(error);
        if (stale()) return;
        const joining = holding.callId !== null;
        hangUp();
        setNotice(noticeOf(error, joining, placing));
        if (placing) void client.invalidateQueries({ queryKey: ['portal', 'public', 'branches'] });
        void client.invalidateQueries({ queryKey: CALL_KEY });
      }
    },
    [client, end, hangUp, release, signedOut],
  );

  const accept = (id: string) => void enter(() => acceptCall(id));
  const place = (branchId: string) => void enter(() => startCall(branchId), true);

  const press = async () => {
    if (pressing.current) return;
    pressing.current = true;
    setNotice(null);
    const mine = generation.current;
    const list = branches.data?.branches ?? (await branches.refetch()).data?.branches;
    pressing.current = false;
    if (generation.current !== mine) return;
    if (!list) setNotice('error.generic');
    else if (list.length === 0) setNotice('noBranch');
    else if (list.length === 1) place(list[0]!.id);
    else setChoosing(true);
  };

  // The held call is no longer the open one: refused, timed out or ended elsewhere. Read from the
  // cache, which already holds the new call when `held.call` is first set.
  useEffect(() => {
    const call = held?.call;
    if (!call) return;
    const latest = client.getQueryData<Current>(CALL_KEY);
    if (!latest || latest.call?.id === call.id) return;
    release();
    const mine = generation.current;
    void getCall(call.id)
      .then(
        (closed): Notice => {
          if (closed.status === 'callback') return 'callback';
          return closed.status === 'missed' && closed.direction === 'inbound'
            ? 'noAnswer'
            : 'ended';
        },
        (error: unknown): Notice => {
          signedOut(error);
          return 'ended';
        },
      )
      .then((next) => {
        if (generation.current === mine) setNotice(next);
      });
  }, [client, current.data, held, release, signedOut]);

  // `held.call` says which call this tab holds; its live status comes from the polls.
  const latest = current.data?.call;
  const heldCall = held?.call && latest?.id === held.call.id ? latest : (held?.call ?? null);
  const waiting = heldCall?.status === 'waiting';
  const unconnected = held && !held.connected ? held.call?.id : undefined;
  // Entering or leaving the queue starts the time anew.
  useEffect(() => {
    if (!unconnected) return;
    const timer = setTimeout(
      () => {
        const placing = slot.current?.placing;
        const answered = client.getQueryData<Current>(CALL_KEY)?.call?.status === 'active';
        hangUp();
        setNotice(placing ? (answered ? 'ended' : 'noAnswer') : 'error.connect');
      },
      waiting ? WAIT_DEADLINE_MS : DEADLINE_MS,
    );
    return () => clearTimeout(timer);
  }, [client, hangUp, unconnected, waiting]);

  useEffect(
    () => () => {
      generation.current += 1;
      slot.current?.dropped.abort();
      slot.current?.room?.leave();
      slot.current = null;
    },
    [],
  );

  // An open call this tab does not hold: the spa ringing, or my own after a reload.
  const openCall = held ? null : (current.data?.call ?? null);
  const other = openCall?.id === expired && openCall.status === 'ringing' ? null : openCall;
  const incoming = other?.direction === 'outbound' && other.status === 'ringing' ? other : null;
  const incomingId = incoming?.id;
  useEffect(() => {
    if (!incomingId) return;
    const stop = startRing();
    // Silenced here even if no poll says the ring is over.
    const timer = setTimeout(() => setExpired(incomingId), DEADLINE_MS);
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [incomingId]);

  const boxed = held !== null || other !== null || notice !== null;
  const state = held
    ? held.connected
      ? t('call.talking')
      : heldCall?.direction === 'inbound'
        ? t(waiting ? 'call.waiting' : 'call.dialing')
        : t('call.connecting')
    : t(other?.status === 'waiting' ? 'call.waiting' : 'call.openCall');

  return (
    <>
      {boxed ? (
        <div aria-label={t('call.title')} className="khach-call" role="region">
          {held || other ? (
            <>
              {incoming ? <p role="alert">{t('call.incoming')}</p> : <p role="status">{state}</p>}
              {held?.audioBlocked ? (
                <button
                  className="khach-action"
                  onClick={() => void slot.current?.room?.startAudio()}
                  type="button"
                >
                  <Volume2 aria-hidden="true" size={16} />
                  {t('call.enableAudio')}
                </button>
              ) : null}
              <div className="khach-actions">
                {incoming ? (
                  <>
                    <button
                      className="khach-action"
                      onClick={() => accept(incoming.id)}
                      type="button"
                    >
                      <Phone aria-hidden="true" size={16} />
                      {t('call.accept')}
                    </button>
                    <button
                      className="khach-action"
                      onClick={() => void end(incoming.id)}
                      type="button"
                    >
                      {t('call.decline')}
                    </button>
                  </>
                ) : (
                  <>
                    {other?.status === 'active' ? (
                      <button
                        className="khach-action"
                        onClick={() => accept(other.id)}
                        type="button"
                      >
                        <Phone aria-hidden="true" size={16} />
                        {t('call.rejoin')}
                      </button>
                    ) : null}
                    <button
                      className="khach-action"
                      onClick={() => (other ? void end(other.id) : hangUp())}
                      type="button"
                    >
                      <PhoneOff aria-hidden="true" size={16} />
                      {t('call.hangUp')}
                    </button>
                  </>
                )}
              </div>
            </>
          ) : null}
          {notice ? (
            <>
              <p role="alert">{t(`call.${notice}`)}</p>
              <button className="khach-action" onClick={() => setNotice(null)} type="button">
                {t('call.close')}
              </button>
            </>
          ) : null}
        </div>
      ) : (
        <button
          aria-label={t('call.button')}
          className="khach-hotline"
          onClick={() => void press()}
          type="button"
        >
          <Phone aria-hidden="true" size={24} />
        </button>
      )}
      {choosing && !boxed ? (
        <BranchDialog
          branches={branches.data?.branches ?? []}
          onClose={() => setChoosing(false)}
          onStart={place}
        />
      ) : null}
    </>
  );
}

function BranchDialog({
  branches,
  onClose,
  onStart,
}: Readonly<{
  branches: readonly PublicBranch[];
  onClose: () => void;
  onStart: (branchId: string) => void;
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = branches.find((branch) => branch.id === selectedId) ?? branches[0];

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) dialog.showModal();
  }, []);

  // Closing first lets the browser return focus to the hotline button.
  const close = () => dialogRef.current?.close();

  return (
    <dialog aria-labelledby={titleId} className="khach-sheet" onClose={onClose} ref={dialogRef}>
      <h2 id={titleId}>{t('call.title')}</h2>
      <fieldset className="khach-radio">
        <legend>{t('call.chooseBranch')}</legend>
        {branches.map((branch) => (
          <label key={branch.id}>
            <input
              checked={selected?.id === branch.id}
              name={`${titleId}-branch`}
              onChange={() => setSelectedId(branch.id)}
              type="radio"
              value={branch.id}
            />
            {branch.name}
          </label>
        ))}
      </fieldset>
      <div className="khach-actions">
        <button
          className="khach-action"
          onClick={() => {
            close();
            if (selected) onStart(selected.id);
          }}
          type="button"
        >
          {t('call.start')}
        </button>
        <button className="khach-action" onClick={close} type="button">
          {t('call.cancel')}
        </button>
      </div>
    </dialog>
  );
}
