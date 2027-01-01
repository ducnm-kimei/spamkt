// S36-02a: room tokens and TURN credentials. Cloudflare is always a stubbed fetch.
import { callJoinSchema } from '@spamkt/shared';
import { jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_TOKEN_SECONDS, CallMedia } from '../../src/modules/call/call-media.js';
import type { ApiConfig } from '../../src/platform/config/config.module.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';

const TENANT = '0199f000-0000-7000-8000-0000000000a1';
const CALL = '0199f000-0000-7000-8000-0000000000c1';
const SECRET = 'livekit-test-secret-0123456789ab';
const livekit = { apiKey: 'key1', apiSecret: () => SECRET };
const media = (calls?: object) => new CallMedia({ calls } as unknown as ApiConfig);
const withTurn = () =>
  media({ ...livekit, turn: { keyId: 'turn-key', apiToken: () => 'turn-token' } });

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function expectUnavailable(run: () => unknown): Promise<void> {
  let error: unknown;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  if (!(error instanceof AppException)) throw new Error('expected an AppException');
  expect({ status: error.getStatus(), code: error.code, detail: error.detail }).toEqual({
    status: 503,
    code: 'CALL_UNAVAILABLE',
    detail: undefined,
  });
}

describe('CallMedia', () => {
  it('answers 503 CALL_UNAVAILABLE when calls are not configured', async () => {
    await expectUnavailable(() => media().requireConfigured());
    await expectUnavailable(() => media().token(TENANT, CALL, 'staff'));
    expect(() => media(livekit).requireConfigured()).not.toThrow();
  });

  it.each(['staff', 'customer'] as const)(
    'signs a 60-second audio-only token for one room, naming only the side (%s)',
    async (side) => {
      expect(CALL_TOKEN_SECONDS).toBe(60);
      const now = Date.now() / 1000;
      const token = await media(livekit).token(TENANT, CALL, side);
      const { payload, protectedHeader } = await jwtVerify(token, Buffer.from(SECRET, 'utf8'), {
        algorithms: ['HS256'],
        issuer: 'key1',
      });
      expect(protectedHeader.alg).toBe('HS256');
      expect(payload.sub).toBe(side);
      expect(Math.abs((payload.exp ?? 0) - now - 60)).toBeLessThanOrEqual(2);
      expect(payload.video).toEqual({
        room: `${TENANT}:${CALL}`,
        roomJoin: true,
        canPublish: true,
        canPublishSources: ['microphone'],
        canSubscribe: true,
        canPublishData: false,
      });
      expect(Object.keys(payload).sort()).toEqual(['exp', 'iss', 'nbf', 'sub', 'video']);
    },
  );

  it('gives no ICE server without a TURN pair, and calls nobody', async () => {
    expect(await media(livekit).iceServers()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks Cloudflare once; drops port 53 URLs, emptied servers and unknown fields', async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'], region: 'x' },
          {
            urls: [
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turn:turn.cloudflare.com:53?transport=udp',
              'turns:turn.cloudflare.com:5349?transport=tcp',
            ],
            username: 'u',
            credential: 'c',
            credentialType: 'password',
          },
          { urls: 'stun:stun.cloudflare.com:53' },
        ],
        extra: true,
      }),
    );
    const servers = await withTurn().iceServers();
    expect(servers).toEqual([
      { urls: ['stun:stun.cloudflare.com:3478'] },
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
        ],
        username: 'u',
        credential: 'c',
      },
    ]);
    expect(callJoinSchema.safeParse({ token: 't', iceServers: servers }).success).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://rtc.live.cloudflare.com/v1/turn/keys/turn-key/credentials/generate-ice-servers',
    );
    expect(init).toMatchObject({
      method: 'POST',
      headers: { Authorization: 'Bearer turn-token' },
      body: JSON.stringify({ ttl: 3600 }),
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each<[string, () => Promise<Response>]>([
    [
      'a 500',
      async () => Response.json({ iceServers: [{ urls: ['stun:a:3478'] }] }, { status: 500 }),
    ],
    ['a rejected fetch', () => Promise.reject(new Error('network'))],
    ['bad JSON', async () => new Response('<html>')],
    ['a null body', async () => Response.json(null)],
    ['another shape', async () => Response.json({ iceServers: [{ urls: [1] }] })],
    ['no server', async () => Response.json({ iceServers: [] })],
    ['only port 53 URLs', async () => Response.json({ iceServers: [{ urls: ['stun:a:53'] }] })],
  ])('answers 503 CALL_UNAVAILABLE on %s', async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    await expectUnavailable(() => withTurn().iceServers());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
