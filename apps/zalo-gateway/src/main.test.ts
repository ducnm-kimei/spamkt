import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GATEWAY_MODE, gatewayReport, main } from './main.js';

const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));

describe('@spamkt/zalo-gateway skeleton', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has no side effects on import', async () => {
    const write = vi.spyOn(process.stdout, 'write');
    vi.resetModules();
    const mod = await import('./main.js');
    expect(mod.GATEWAY_MODE).toBe('inert');
    expect(write).not.toHaveBeenCalled();
  });

  it('reports an inert gateway that holds no Zalo session', () => {
    expect(gatewayReport()).toEqual({
      service: 'zalo-gateway',
      mode: GATEWAY_MODE,
      sessions: 0,
      message: expect.stringContaining('no Zalo session'),
    });
    // Never pretend to be online: session states are reported only once S0-10 holds real sessions.
    expect(JSON.stringify(gatewayReport())).not.toMatch(/connected|qr_required|connecting/i);
  });

  it('writes exactly one JSON line and exits with 0', () => {
    const lines: string[] = [];
    expect(main((line) => lines.push(line))).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith('\n')).toBe(true);
    expect(JSON.parse(lines[0] ?? '')).toEqual(gatewayReport());
  });

  it('runs as an executable that exits cleanly', () => {
    // Node 24 strips the types itself; a non-zero exit or a hang makes execFileSync throw.
    const stdout = execFileSync(process.execPath, ['--no-warnings', entry], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    const lines = stdout.trim().split('\n');
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([gatewayReport()]);
  });

  // zca-js arrives in S0-10, pinned to exactly 2.2.0 (ADR 0001); this skeleton must not carry it.
  it('declares no dependencies, so no Zalo SDK is installed yet', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const fields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
    for (const field of fields) {
      expect(manifest[field], field).toBeUndefined();
    }
  });
});
