import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const caddy = readFileSync(new URL('../deploy/docker/Caddyfile', import.meta.url), 'utf8');
const tunnel = readFileSync(new URL('../deploy/docker/Caddyfile.tunnel', import.meta.url), 'utf8');
const makefile = readFileSync(new URL('../Makefile', import.meta.url), 'utf8');
const compose = readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8');

describe('customer web dev routing', () => {
  it('routes only /khach and its descendants to customer-web with the prefix kept', () => {
    expect(caddy).toMatch(/@khach path \/khach \/khach\/\*/);
    expect(caddy).toMatch(/handle @khach\s*\{\s*reverse_proxy customer-web:3000\s*\}/);
    expect(caddy).not.toMatch(/\bhandle_path\b/);
    expect(caddy).not.toMatch(/strip_prefix\s+\/khach/);
  });

  it('rejects the customer route on the platform host', () => {
    expect(caddy).toMatch(
      /@platformKhach\s*\{\s*host admin\.spa\.localhost\s*path \/khach \/khach\/\*\s*\}/,
    );
    expect(caddy).toMatch(/handle @platformKhach\s*\{\s*respond 404\s*\}/);
  });

  it('keeps probes and API ahead of customer routes and the web fallback last', () => {
    const markers = ['@probe', '@api', '@platformKhach', '@khach', 'handle {'];
    const positions = markers.map((marker) => caddy.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(caddy.slice(positions[4])).toMatch(/handle \{\s*reverse_proxy web:3000\s*\}/);
  });

  it('builds a non-root standalone customer server', () => {
    const dockerfile = readFileSync(
      new URL('../deploy/docker/customer-web.Dockerfile', import.meta.url),
      'utf8',
    );
    expect(dockerfile).toContain('npm run build --workspace @spamkt/customer-web');
    const runtime = dockerfile.split('FROM base AS runtime')[1];
    expect(runtime).toContain('USER node');
    expect(runtime).toContain('WORKDIR /app/apps/customer-web');
    expect(runtime).toMatch(/CMD \["node",\s*"server.js"\]/);
  });

  it('includes the customer workspace in image builds, generation and offline tests', () => {
    expect(makefile).toMatch(/for app in api web customer-web zalo-gateway;/);
    expect(makefile).toMatch(/^GENERATED_API := .*apps\/customer-web\/lib\/api\/schema\.d\.ts/m);
    expect(makefile).toMatch(
      /^customer-web-test:.*\n\t\$\(TOOLS_NODEPS\) npm test -w apps\/customer-web/m,
    );
  });

  it('starts customer-web with its own image, /khach healthcheck and Caddy dependency', () => {
    const service = compose.match(/^ {2}customer-web:\n[\s\S]*?(?=^ {2}\S)/m)?.[0];
    expect(service).toBeDefined();
    expect(service).toContain('deploy/docker/customer-web.Dockerfile');
    expect(service).toContain('http://127.0.0.1:3000/khach/');
    expect(service).not.toContain('PLATFORM_HOST');
    expect(service).not.toContain('environment:');
    expect(compose).toMatch(/customer-web: \{ condition: service_healthy \}/);
  });
});

// deploy/docker/Caddyfile.tunnel repeats the dev routes for a server behind a tunnel: the same
// invariants must hold there, and no hostname may be written into the file.
describe('tunnel Caddyfile routing', () => {
  it('keeps the same route order and /khach rules as the dev file', () => {
    expect(tunnel).toMatch(/handle @khach\s*\{\s*reverse_proxy customer-web:3000/);
    expect(tunnel).not.toMatch(/\bhandle_path\b/);
    expect(tunnel).not.toMatch(/strip_prefix\s+\/khach/);
    // The order of the `handle` blocks decides which route wins: compare them, not the matchers.
    const markers = [
      'handle @probe {',
      'handle @api {',
      'handle @platformKhach {',
      'handle @khach {',
      'handle {',
    ];
    const positions = markers.map((marker) => tunnel.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('trusts the private proxy in front of it, so the https scheme survives', () => {
    // Without it Caddy rewrites X-Forwarded-Proto to http and the API refuses every write (403).
    expect(tunnel).toMatch(/servers\s*\{\s*trusted_proxies static private_ranges\s*\}/);
  });

  it('opens no site but the dev hosts and ones named by an environment variable', () => {
    const addresses = tunnel
      .split('\n')
      .filter((line) => /^\S.*\{$/.test(line) && !line.startsWith('#') && line !== '{')
      .flatMap((line) =>
        line
          .slice(0, -1)
          .trim()
          .split(/\s*,\s*/),
      );
    expect(addresses.length).toBeGreaterThan(0);
    const allowed =
      /^http:\/\/(\*\.)?(spa\.localhost|admin\.spa\.localhost|\{\$[A-Z_]+:[a-z.]+\.invalid\})$/;
    for (const address of addresses) expect(address).toMatch(allowed);
  });

  it('rejects the customer route on the platform host', () => {
    expect(tunnel).toMatch(
      /@platformKhach\s*\{\s*host admin\.spa\.localhost \{\$PLATFORM_HOST:[^}]+\}\s*path \/khach \/khach\/\*\s*\}/,
    );
    expect(tunnel).toMatch(/handle @platformKhach\s*\{\s*respond 404\s*\}/);
  });

  it('takes every hostname from the environment, with a never-matching fallback', () => {
    expect(tunnel).not.toMatch(/http:\/\/[^\s{]*spa-co\.shop/);
    for (const name of ['PLATFORM_HOST', 'TUNNEL_ROOT_DOMAIN', 'MEDIA_HOST']) {
      expect(tunnel).toContain(`{$${name}:`);
      expect(tunnel).not.toMatch(new RegExp(`\\{\\$${name}\\}`));
    }
    expect(tunnel).toMatch(/\.invalid\}/);
  });

  it('proxies the media host to MinIO but never its admin API', () => {
    expect(tunnel).toMatch(
      /@minioAdmin path \/minio\/admin \/minio\/admin\/\*\s*handle @minioAdmin\s*\{\s*respond 404/,
    );
    expect(tunnel).toMatch(/reverse_proxy minio:9000/);
  });
});
