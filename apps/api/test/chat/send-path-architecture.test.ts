import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const outbound = 'modules/chat/send/outbound.repository.ts';
// Only the processor imports the gateway client today; registration imports the processor.
const gatewayImporters = ['modules/chat/send/send.processor.ts'];
function sources(dir: string): string[] {
  return readdirSync(join(root, 'apps/api/src', dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    return entry.isDirectory()
      ? sources(path)
      : /\.ts$/.test(path) && !path.endsWith('.test.ts')
        ? [path]
        : [];
  });
}
function violations(path: string, text: string): string[] {
  const errors: string[] = [];
  if (path !== outbound && /\bsendJob\s*\(/.test(text)) errors.push('sendJob outside outbound');
  // The processor consumes this job; only outbound may construct a send job request.
  if (path !== outbound && /\btype\s*:\s*['"]message\.send['"]/.test(text))
    errors.push('send job outside outbound');
  for (const [, spec] of text.matchAll(/\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    if (spec?.includes('gateway-client') && !gatewayImporters.includes(path))
      errors.push('gateway import');
  }
  return errors;
}

describe('send path architecture', () => {
  it('keeps send job construction in S2-14 and gateway access in the processor', () => {
    const files = sources('');
    expect(files).toContain(outbound);
    expect(
      files.flatMap((path) =>
        violations(path, readFileSync(join(root, 'apps/api/src', path), 'utf8')).map(
          (rule) => `${path}: ${rule}`,
        ),
      ),
    ).toEqual([]);
  });
  it.each([
    ['sendJob(tenant, message)', 'sendJob outside outbound'],
    ["{ type: 'message.send' }", 'send job outside outbound'],
    ["import { GatewayClient } from './gateway-client.js'", 'gateway import'],
  ])('rejects a new send path: %s', (text, error) => {
    expect(violations('modules/booking/notice.ts', text)).toEqual([error]);
  });
});
