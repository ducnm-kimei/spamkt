// S36-04: LiveKit is an opt-in Compose overlay. Text assertions only, as in customer-web-routing.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
// Types only: a static import would pull @spamkt/shared, which has no build output here.
interface CallsModule {
  parseCallConfig(
    env: Readonly<Record<string, string | undefined>>,
    readFile: (path: string) => string | undefined,
  ): { ok: boolean; value?: { apiKey: string; apiSecret: () => string; turn?: unknown } };
}

// calls.ts takes only its default file reader from crypto.ts; every call below passes its own.
vi.mock('../apps/api/src/platform/config/crypto.js', () => ({ readSecretFile: () => undefined }));

const { parseCallConfig } = (await import(
  new URL('../apps/api/src/platform/config/calls.ts', import.meta.url).href
)) as CallsModule;

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('call Compose overlays', () => {
  it('keeps calls out of the default stack', () => {
    expect(read('compose.yaml')).not.toMatch(/livekit|LIVEKIT_|CF_TURN/);
  });

  it('pins LiveKit, publishes no port and requires the key and the secret file', () => {
    const overlay = read('compose.call.yaml');
    expect(overlay).toContain('image: livekit/livekit-server:v1.14.1');
    expect(overlay).not.toMatch(/\bports:/);
    expect(overlay).toContain('LIVEKIT_API_KEY: ${LIVEKIT_API_KEY:?');
    expect(overlay).toContain('LIVEKIT_API_SECRET_HOST_FILE:?');
  });

  it('hands secrets over as files, never as environment values', () => {
    const overlay = read('compose.call.yaml');
    const api = overlay.match(/^ {2}api:\n[\s\S]*?(?=^ {2}\S)/m)?.[0];
    expect(api).toContain('LIVEKIT_API_SECRET_FILE: /run/secrets/livekit_api_secret');
    expect(overlay).not.toMatch(/^\s*(LIVEKIT_API_SECRET|CF_TURN_API_TOKEN):/m);
  });

  it('gives the api a configuration it accepts without TURN', () => {
    const env = {
      LIVEKIT_API_KEY: 'k',
      LIVEKIT_API_SECRET_FILE: '/run/secrets/livekit_api_secret',
      CF_TURN_KEY_ID: '',
      CF_TURN_API_TOKEN_FILE: '',
    };
    const secret = 's'.repeat(32);
    const result = parseCallConfig(env, (path) =>
      path === env.LIVEKIT_API_SECRET_FILE ? secret : undefined,
    );
    expect(result.ok).toBe(true);
    expect(result.value?.apiKey).toBe('k');
    expect(result.value?.apiSecret()).toBe(secret);
    expect(result.value?.turn).toBeUndefined();
    const overlay = read('compose.call.yaml');
    for (const name of Object.keys(env)) expect(overlay).toContain(`${name}: `);
  });

  it('refuses a TURN token file without its key id instead of starting with TURN off', () => {
    expect(read('compose.call.yaml')).toContain(
      'CF_TURN_KEY_ID: ${CF_TURN_KEY_ID:-${CF_TURN_API_TOKEN_HOST_FILE:+${CF_TURN_KEY_ID:?',
    );
  });

  it('leaves a TURN key id without its token file to the api, which refuses it', () => {
    const result = parseCallConfig(
      {
        LIVEKIT_API_KEY: 'k',
        LIVEKIT_API_SECRET_FILE: '/run/secrets/livekit_api_secret',
        CF_TURN_KEY_ID: 'turn-key',
        CF_TURN_API_TOKEN_FILE: '',
      },
      () => 's'.repeat(32),
    );
    expect(result).toMatchObject({ ok: false, missing: ['CF_TURN_API_TOKEN_FILE'] });
  });

  it('publishes the media ports only in the public IP fallback', () => {
    const fallback = read('compose.call-public.yaml');
    expect(fallback).toContain("'7881:7881'");
    expect(fallback).toContain("'7882:7882/udp'");
  });
});

describe.each(['deploy/docker/Caddyfile', 'deploy/docker/Caddyfile.tunnel'])(
  'LiveKit signaling in %s',
  (path) => {
    const caddy = read(path);

    it('exposes only the signaling path, without the prefix', () => {
      expect(caddy).toMatch(/^\s*@livekit path \/livekit\/rtc \/livekit\/rtc\/\*$/m);
      expect(caddy).toMatch(
        /handle @livekit \{\s*uri strip_prefix \/livekit\s*reverse_proxy livekit:7880\b/,
      );
      expect(caddy).not.toMatch(/call-test|handle_path/);
    });

    it('redacts the room token from the logs', () => {
      expect(caddy).toMatch(/request>uri query \{\s*replace access_token REDACTED\s*\}/);
    });

    it('routes calls after the API and before the web fallback', () => {
      const markers = ['handle @api {', 'handle @livekit {', 'handle {'];
      const positions = markers.map((marker) => caddy.indexOf(marker));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    });
  },
);

it('overwrites X-Forwarded-Host towards LiveKit behind the tunnel', () => {
  expect(read('deploy/docker/Caddyfile.tunnel')).toMatch(
    /reverse_proxy livekit:7880 \{\s*header_up X-Forwarded-Host \{http\.request\.host\}\s*\}/,
  );
});

it.each(['apps/web/next.config.mjs', 'apps/customer-web/next.config.mjs'])(
  'lets DEV_ORIGIN open next dev in %s',
  (path) => {
    expect(read(path)).toContain('allowedDevOrigins: [process.env.DEV_ORIGIN]');
  },
);

it('documents the host files in .env.example and enables nothing', () => {
  const example = read('.env.example');
  expect(example).toMatch(/^# LIVEKIT_API_SECRET_HOST_FILE=/m);
  expect(example).toMatch(/^# CF_TURN_API_TOKEN_HOST_FILE=/m);
  expect(example).not.toMatch(/^\s*(LIVEKIT_|CF_TURN)/m);
});
