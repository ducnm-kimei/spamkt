import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const source = readFileSync(new URL('../smoke-zalo.sh', import.meta.url), 'utf8');

test('the first failing spec determines the exit code', () => {
  const assignment = source.split('\n').find((line) => line.startsWith('step=$(sed'));
  assert.ok(assignment);
  const dir = mkdtempSync(join(tmpdir(), 'e2e-driver-'));
  try {
    const file = join(dir, 'output');
    writeFileSync(file, 'e2e-zalo: FAILED at s3-reply\ne2e-zalo: FAILED at s4-hold\n');
    const result = spawnSync('sh', ['-c', `${assignment}\nprintf '%s' "$step"`], {
      env: { ...process.env, E2E_OUT: file }, encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 's3-reply');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed S4 setup runs the S3 cleanup path before exit 30', () => {
  const block = source.slice(source.indexOf('log "e2e setup S4:'), source.indexOf('log "e2e: the browser'));
  const result = spawnSync('sh', ['-c', `
    log() { :; }
    driver() { return 1; }
    cleanup_s3() { printf '%s\\n' "$*"; }
    fail() { exit "$1"; }
    COMPOSE=cleanup_s3
    S3_HANDOFF=/zalodata/scripted-zca/e2e/s3.json
    S4_HANDOFF=/zalodata/scripted-zca/e2e/s4.json
    ${block}
  `], { encoding: 'utf8' });
  assert.equal(result.status, 30);
  assert.match(result.stdout, /E2E_S3_CLEANUP_ONLY=1/);
  assert.match(result.stdout, /E2E_S3_HANDOFF=\/zalodata\/scripted-zca\/e2e\/s3.json/);
  assert.match(result.stdout, /e2e-zalo s3-inbox-flow\.spec\.mjs/);
});
