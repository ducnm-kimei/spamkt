import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const spec = readFileSync(new URL('./s7-campaign-flow.spec.mjs', import.meta.url), 'utf8');
const phoneSource = readFileSync(new URL('../../packages/shared/src/phone-in-text.ts', import.meta.url), 'utf8');
const containsPhoneInText = vm.runInNewContext(
  `${phoneSource.replace('export const', 'const').replace('export function containsPhoneInText(text: string): boolean', 'function containsPhoneInText(text)').replace('codePointAt(0)!', 'codePointAt(0)')}\ncontainsPhoneInText;`,
);

test('S7 campaign fixture satisfies the real template phone guard for adversarial random bytes', () => {
  const flow = spec.slice(spec.indexOf("test('S7 event campaign:"));
  const suffix = flow.match(/const suffix\s*=\s*[\s\S]*?;/)?.[0];
  const template = flow.match(/const campaignName\s*=[\s\S]*?;/)?.[0];
  assert.ok(suffix, 'the fixture suffix declaration must exist');
  assert.ok(template, 'the fixture template declaration must exist');
  for (const hex of ['0000000000', '1234567890', '1234A5678B', '12AB34CD56', 'ABCDEF0123']) {
    const value = vm.runInNewContext(`${suffix}\n${template}\ntemplate;`, {
      randomBytes: (size) => {
        assert.equal(size, 5);
        return Buffer.from(hex, 'hex');
      },
    });
    // This is the same guard used by validateCampaignTemplate, including digits across letters.
    assert.equal(containsPhoneInText(value), false,
      'the synthetic template must pass the real phone guard');
    assert.equal(/^S7SWEEP-TPL-[A-Z0-9]+ \{ten_khach\}$/.test(value), true,
      'keep the canary and customer variable');
  }
});

test('S7 failure diagnostics identify the inner check without private error details', async () => {
  assert.match(spec, /e2e-zalo: detail s7-campaign submit-disabled/);
  const code = spec.slice(spec.indexOf('const step = async'), spec.indexOf('async function personPage('));
  for (const [message, category] of [
    ['private assertion details', 'assertion-or-action'],
    ['Timeout exceeded: private request details', 'timeout'],
    ['strict mode violation: private locator details', 'strict-locator'],
  ]) {
    const logs = [];
    const step = vm.runInNewContext(`${code}\nstep;`, {
      STEP_MS: 1_000, test: { step: async (name, fn) => fn() },
      console: { log: (line) => logs.push(line) },
    });
    await assert.rejects(step('s7-campaign', async () => {
      throw new Error(message);
    }), (error) => error.message === 'e2e-zalo: step s7-campaign failed' &&
      error.cause instanceof Error && error.cause.message === message);
    assert.deepEqual(logs, [
      `e2e-zalo: detail s7-campaign ${category}`,
      'e2e-zalo: FAILED at s7-campaign',
    ]);
  }
});
