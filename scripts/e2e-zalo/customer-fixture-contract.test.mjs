import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

test('S7 imported customer names cannot trip the export phone-leak checks', () => {
  const source = readFileSync(new URL('../../apps/api/test/smoke/zalo-smoke.ts', import.meta.url), 'utf8');
  const setup = source.slice(source.indexOf('async function setupS7('), source.indexOf('async function advanceS7('));
  const suffixStart = setup.indexOf('const suffix =');
  const suffixEnd = setup.indexOf('const serviceName', suffixStart);
  const suffix = suffixStart >= 0 && suffixEnd > suffixStart
    ? setup.slice(suffixStart, suffixEnd).trim()
    : undefined;
  const names = setup.split('\n').find((line) => line.trim().startsWith('const importedNames ='));
  assert.ok(suffix);
  assert.ok(names);
  for (const hex of ['000000000000', '123456789012', '999999999999', 'ABCDEF012345']) {
    const imported = vm.runInNewContext(`${suffix}\n${names}\nimportedNames;`, {
      randomBytes: (size) => {
        assert.equal(size, 6);
        return Buffer.from(hex, 'hex');
      },
    });
    assert.equal(new Set(imported).size, 2);
    for (const name of imported) {
      assert.match(name, /^S7SWEEP-IMP-[A-Z0-9]+-[AB]$/);
      assert.equal(/\d{9,}/.test(name), false, 'synthetic names must not resemble unmasked phones');
    }
  }
});

test('customer export sweep suffix stays unique and cannot resemble a phone', () => {
  const source = readFileSync(new URL('../../apps/api/test/customer/customer-export-leak-scan.test.ts', import.meta.url), 'utf8');
  const suffix = source.match(/const R\s*=\s*[^;]+;/)?.[0];
  assert.ok(suffix, 'the customer export sweep suffix declaration must exist');
  const values = [];
  for (const hex of ['000000000000', '123456789012', '999999999999', 'ABCDEF012345']) {
    const value = vm.runInNewContext(`${suffix}\nR;`, {
      randomBytes: (size) => {
        assert.equal(size, 6);
        return Buffer.from(hex, 'hex');
      },
    });
    const name = `S7SWEEP-CUST-${value}`;
    assert.match(name, /^S7SWEEP-CUST-[A-P]{12}$/);
    assert.equal(/\d{9,}/.test(name), false, 'synthetic names must not resemble unmasked phones');
    values.push(value);
  }
  assert.equal(new Set(values).size, values.length, 'distinct random hex values must remain distinct');
});
