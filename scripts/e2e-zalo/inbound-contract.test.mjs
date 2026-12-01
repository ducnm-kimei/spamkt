import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

test('S7 scripted inbound stays readable by the gateway user after atomic publication', () => {
  const spec = readFileSync(new URL('./s7-campaign-flow.spec.mjs', import.meta.url), 'utf8');
  const code = spec.slice(spec.indexOf('function inbound('), spec.indexOf("test('S7 event campaign:"));
  const dir = mkdtempSync(join(tmpdir(), 's7-inbound-'));
  try {
    const inbound = vm.runInNewContext(`${code}\ninbound;`, {
      CONTROL_DIR: dir, join, Date, randomBytes: () => Buffer.alloc(2), writeFileSync, renameSync,
    });
    const files = [];
    const text = 'S7SWEEP-REPLY-FIXTURE';
    inbound({ accountId: '.', customerUid: '9000000000000000001' }, text, files);
    assert.equal(files.length, 2);
    const [temporary, published] = files;
    assert.equal(existsSync(temporary), false);
    assert.equal(JSON.parse(readFileSync(published, 'utf8')).text, text);
    // The browser writes as root; the fake gateway reads the shared volume as node.
    assert.equal(statSync(published).mode & 0o004, 0o004, 'the gateway must be able to read the inbound fixture');
    assert.equal(statSync(published).mode & 0o022, 0, 'other users must not be able to change the fixture');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
