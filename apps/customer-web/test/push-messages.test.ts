import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { messages } from '../lib/i18n';

const push = messages.push as Record<string, unknown>;

it('never mentions marketing words', () => {
  expect(JSON.stringify(push)).not.toMatch(/ưu đãi|tin nhắn|khuyến mãi/i);
});

it('has the five guide bodies', () => {
  for (const screen of ['ios_install', 'in_app', 'denied', 'unsupported', 'insecure']) {
    expect(messages.push.body).toHaveProperty(screen);
  }
});

function get(path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], push);
}

it('defines every literal push.* key the code uses', () => {
  const files = [
    ...readdirSync(join(__dirname, '../components')).map((f) =>
      join(__dirname, '../components', f),
    ),
  ].filter((f) => /push-|account-tab/.test(f));
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/'push\.([A-Za-z.]+)'/g)) {
      expect(typeof get(match[1] ?? ''), `${file}: push.${match[1]}`).toBe('string');
    }
  }
  for (const notice of [
    'enabled',
    'disabled',
    'dismissed',
    'failed',
    'disableFailed',
    'notConfigured',
  ]) {
    expect(typeof push[notice]).toBe('string');
  }
});
