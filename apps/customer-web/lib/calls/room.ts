// Copied from apps/web/lib/calls/room.ts (on purpose no shared package): a fix goes into both files.
// The media side of a call (docs/plan/in-app-calling-spec.md): enter the LiveKit room with the
// token of the API, publish the microphone, play the other side. livekit-client loads on first use.
// The token and the TURN credentials are short-lived secrets: never logged (invariant 7).
import type { CallJoin } from '@spamkt/shared';

export type MicError = 'denied' | 'missing' | 'unsupported';

/** Asks for the microphone before any call is placed or answered; null when it can be used. */
export async function requestMicrophone(): Promise<MicError | null> {
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia) return 'unsupported';
  try {
    const stream = await devices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    return null;
  } catch (error) {
    const name = (error as { name?: unknown }).name;
    return name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'missing';
  }
}

export interface CallRoom {
  leave(): void;
  startAudio(): Promise<void>;
}

export async function joinCallRoom(
  join: CallJoin,
  on: {
    connected(): void;
    ended(reason: 'peer' | 'lost' | 'replaced'): void;
    audioBlocked(blocked: boolean): void;
  },
): Promise<CallRoom> {
  const { DisconnectReason, Room, RoomEvent } = await import('livekit-client');
  const room = new Room();
  const players: HTMLMediaElement[] = [];
  let over = false;
  const end = (reason: 'peer' | 'lost' | 'replaced') => {
    if (over) return;
    over = true;
    on.ended(reason);
  };
  const leave = () => {
    room.removeAllListeners();
    for (const element of players.splice(0)) element.remove();
    void room.disconnect();
  };
  const startAudio = async () => {
    try {
      await room.startAudio();
      on.audioBlocked(false);
    } catch {
      on.audioBlocked(true); // the call goes on; the user can turn the speaker on by a tap
    }
  };
  room
    .on(RoomEvent.TrackSubscribed, (track) => {
      const element = track.attach();
      players.push(element);
      document.body.append(element);
      on.connected();
    })
    .on(RoomEvent.ParticipantDisconnected, () => end('peer'))
    .on(RoomEvent.Disconnected, (reason) =>
      end(reason === DisconnectReason.DUPLICATE_IDENTITY ? 'replaced' : 'lost'),
    )
    .on(RoomEvent.AudioPlaybackStatusChanged, () => on.audioBlocked(!room.canPlaybackAudio));
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  try {
    await room.connect(`${scheme}://${window.location.host}/livekit`, join.token, {
      rtcConfig: join.iceServers.length > 0 ? { iceServers: join.iceServers } : {},
    });
    await startAudio();
    await room.localParticipant.setMicrophoneEnabled(true);
  } catch (error) {
    leave();
    throw error;
  }
  return { leave, startAudio };
}
