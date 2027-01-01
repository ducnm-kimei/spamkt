// @vitest-environment jsdom
// S36-03: the media side of a call, as in apps/web. livekit-client and the microphone are fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinCallRoom, requestMicrophone } from '../lib/calls/room';

const fake = vi.hoisted(() => ({
  rooms: [] as {
    emit(event: string, ...args: unknown[]): void;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    localParticipant: { setMicrophoneEnabled: ReturnType<typeof vi.fn> };
  }[],
  connect: async (): Promise<undefined> => undefined,
  microphone: async (): Promise<unknown> => undefined,
}));
vi.mock('livekit-client', () => {
  class Room {
    handlers = new Map<string, (...args: unknown[]) => void>();
    canPlaybackAudio = true;
    localParticipant = { setMicrophoneEnabled: vi.fn(() => fake.microphone()) };
    connect = vi.fn(() => fake.connect());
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
      ParticipantConnected: 'participantConnected',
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
  fake.connect = async () => undefined;
  fake.microphone = async () => undefined;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

  it('the other side leaving is peer only after 8 s', async () => {
    const on = listeners();
    await joinCallRoom(join, on);
    vi.useFakeTimers();
    fake.rooms[0]!.emit('participantDisconnected');
    vi.advanceTimersByTime(7_999);
    expect(on.ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(on.ended.mock.calls).toEqual([['peer']]);
  });

  it.each(['participantConnected', 'trackSubscribed'])(
    'the other side coming back (%s) keeps the call',
    async (event) => {
      const on = listeners();
      await joinCallRoom(join, on);
      vi.useFakeTimers();
      fake.rooms[0]!.emit('participantDisconnected');
      vi.advanceTimersByTime(3_000);
      fake.rooms[0]!.emit(event, { attach: () => document.createElement('audio') });
      vi.advanceTimersByTime(20_000);
      expect(on.ended).not.toHaveBeenCalled();
    },
  );

  it('leave clears the grace timer', async () => {
    const on = listeners();
    const call = await joinCallRoom(join, on);
    vi.useFakeTimers();
    fake.rooms[0]!.emit('participantDisconnected');
    call.leave();
    vi.advanceTimersByTime(20_000);
    expect(on.ended).not.toHaveBeenCalled();
  });

  it('aborted while connecting: disconnects and never turns the microphone on', async () => {
    let connected: () => void = () => undefined;
    fake.connect = () => new Promise((resolve) => (connected = () => resolve(undefined)));
    const dropped = new AbortController();
    const joining = joinCallRoom(join, listeners(), dropped.signal);
    const refused = expect(joining).rejects.toThrow();
    await vi.waitFor(() => expect(fake.rooms[0]?.connect).toHaveBeenCalled());
    dropped.abort();
    expect(fake.rooms[0]!.disconnect).toHaveBeenCalled();
    connected();
    await refused;
    expect(fake.rooms[0]!.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
  });

  it('aborted while the microphone is published: the track is stopped', async () => {
    let published: () => void = () => undefined;
    const stop = vi.fn();
    fake.microphone = () =>
      new Promise((resolve) => (published = () => resolve({ track: { stop } })));
    const dropped = new AbortController();
    const joining = joinCallRoom(join, listeners(), dropped.signal);
    const refused = expect(joining).rejects.toThrow();
    await vi.waitFor(() =>
      expect(fake.rooms[0]?.localParticipant.setMicrophoneEnabled).toHaveBeenCalled(),
    );
    dropped.abort();
    published();
    await refused;
    expect(stop).toHaveBeenCalled();
    expect(fake.rooms[0]!.disconnect).toHaveBeenCalled();
  });

  it('leave never reports ended', async () => {
    const on = listeners();
    const call = await joinCallRoom(join, on);
    call.leave();
    expect(on.ended).not.toHaveBeenCalled();
  });
});
