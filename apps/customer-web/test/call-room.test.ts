// @vitest-environment jsdom
// S36-03: the media side of a call, as in apps/web. livekit-client and the microphone are fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinCallRoom, requestMicrophone } from '../lib/calls/room';

const fake = vi.hoisted(() => ({
  rooms: [] as { emit(event: string, ...args: unknown[]): void }[],
}));
vi.mock('livekit-client', () => {
  class Room {
    handlers = new Map<string, (...args: unknown[]) => void>();
    canPlaybackAudio = true;
    localParticipant = { setMicrophoneEnabled: vi.fn(async () => undefined) };
    connect = vi.fn(async () => undefined);
    startAudio = vi.fn(async () => undefined);
    disconnect = vi.fn(async () => {
      this.emit('disconnected');
    });
    constructor() {
      fake.rooms.push(this);
    }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }
    removeAllListeners() {
      this.handlers.clear();
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      this.handlers.get(event)?.(...args);
    }
  }
  return {
    Room,
    RoomEvent: {
      TrackSubscribed: 'trackSubscribed',
      ParticipantDisconnected: 'participantDisconnected',
      Disconnected: 'disconnected',
      AudioPlaybackStatusChanged: 'audioPlaybackChanged',
    },
    DisconnectReason: { DUPLICATE_IDENTITY: 2 },
  };
});

const withDevices = (getUserMedia: unknown) =>
  vi.stubGlobal('navigator', { mediaDevices: getUserMedia ? { getUserMedia } : undefined });
const refusing = (name: string) => async () => {
  throw Object.assign(new Error('x'), { name });
};
const listeners = () => ({ connected: vi.fn(), ended: vi.fn(), audioBlocked: vi.fn() });
const join = { token: 'fake-token', iceServers: [] };

beforeEach(() => {
  fake.rooms.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe('requestMicrophone', () => {
  it('stops every track when granted', async () => {
    const stop = vi.fn();
    withDevices(async () => ({ getTracks: () => [{ stop }, { stop }] }));
    expect(await requestMicrophone()).toBeNull();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['NotAllowedError', 'denied'],
    ['SecurityError', 'denied'],
    ['NotFoundError', 'missing'],
  ])('%s is %s', async (name, code) => {
    withDevices(refusing(name));
    expect(await requestMicrophone()).toBe(code);
  });

  it('no mediaDevices is unsupported', async () => {
    withDevices(null);
    expect(await requestMicrophone()).toBe('unsupported');
  });
});

describe('joinCallRoom', () => {
  it('a duplicate identity is replaced, and ended fires once', async () => {
    const on = listeners();
    await joinCallRoom(join, on);
    const room = fake.rooms[0]!;
    room.emit('disconnected', 2);
    room.emit('participantDisconnected');
    expect(on.ended.mock.calls).toEqual([['replaced']]);
  });

  it('the other side leaving is peer', async () => {
    const on = listeners();
    await joinCallRoom(join, on);
    fake.rooms[0]!.emit('participantDisconnected');
    expect(on.ended.mock.calls).toEqual([['peer']]);
  });

  it('leave never reports ended', async () => {
    const on = listeners();
    const call = await joinCallRoom(join, on);
    call.leave();
    expect(on.ended).not.toHaveBeenCalled();
  });
});
