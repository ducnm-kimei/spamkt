// @vitest-environment jsdom
// Self-test for the scripted fetch in api-harness: Call keeps headers/bytes/rawBody readable
// through property access without exposing them to equality, spread or Object.keys.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { json, mockApi, type Call } from './helpers/api-harness';

afterEach(() => {
  vi.unstubAllGlobals();
});

function first(calls: Call[]): Call {
  const call = calls[0];
  if (!call) throw new Error('expected a recorded call');
  return call;
}

const jsonPut = async () => {
  const calls = mockApi(() => json({}));
  await fetch('http://x.test/api/x?a=1', {
    method: 'PUT',
    headers: { Authorization: 'Bearer T', 'Content-Type': 'application/json' },
    body: JSON.stringify({ n: 1 }),
  });
  return calls;
};

const binaryPost = async () => {
  const calls = mockApi(() => json({}));
  await fetch('http://x.test/api/up', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'x-client-message-id': 'm1' },
    body: new Uint8Array([1, 2, 3]),
  });
  return calls;
};

describe('api-harness Call', () => {
  it('compares a JSON call without headers', async () => {
    const calls = await jsonPut();
    expect(first(calls)).toEqual({ method: 'PUT', path: '/x', search: '?a=1', body: { n: 1 } });
  });

  it('keeps headers readable on a JSON call', async () => {
    const calls = await jsonPut();
    expect(first(calls).headers.authorization).toBe('Bearer T');
    expect(first(calls).headers['content-type']).toBe('application/json');
  });

  it('keeps headers non-enumerable on a JSON call', async () => {
    const calls = await jsonPut();
    expect(Object.keys(first(calls))).toEqual(['method', 'path', 'search', 'body']);
    expect(Object.getOwnPropertyDescriptor(first(calls), 'headers')?.enumerable).toBe(false);
  });

  it('keeps bytes and headers readable on a binary call', async () => {
    const calls = await binaryPost();
    expect(first(calls).bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(first(calls).headers['x-client-message-id']).toBe('m1');
    expect(first(calls).headers['content-type']).toBe('image/png');
  });

  it('keeps bytes, rawBody and headers non-enumerable on a binary call', async () => {
    const calls = await binaryPost();
    const call = first(calls);
    expect(Object.keys(call)).not.toContain('headers');
    expect(Object.keys(call)).not.toContain('bytes');
    expect(Object.keys(call)).not.toContain('rawBody');
    expect(Object.getOwnPropertyDescriptor(call, 'headers')?.enumerable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(call, 'bytes')?.enumerable).toBe(false);
    expect(call).toEqual({ method: 'POST', path: '/up', search: '', body: {} });
  });

  it('leaves bytes and rawBody absent on a JSON call', async () => {
    const calls = await jsonPut();
    const call = first(calls);
    expect('bytes' in call).toBe(false);
    expect('rawBody' in call).toBe(false);
  });

  it('keeps an empty non-JSON body as empty bytes without rawBody', async () => {
    const calls = mockApi(() => json({}));
    await fetch('http://x.test/api/empty', { method: 'POST' });
    const call = first(calls);
    expect('rawBody' in call).toBe(false);
    expect(call.bytes).toBeInstanceOf(Uint8Array);
    expect(call.bytes).toHaveLength(0);
    expect(Object.getOwnPropertyDescriptor(call, 'bytes')?.enumerable).toBe(false);
  });

  it('passes toStrictEqual without the hidden fields', async () => {
    const calls = await jsonPut();
    expect(first(calls)).toStrictEqual({
      method: 'PUT',
      path: '/x',
      search: '?a=1',
      body: { n: 1 },
    });
  });

  it('compares a list of JSON calls', async () => {
    const calls = mockApi(() => json({}));
    await fetch('http://x.test/api/x?a=1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ n: 1 }),
    });
    await fetch('http://x.test/api/y', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ n: 2 }),
    });
    expect(calls).toEqual([
      { method: 'PUT', path: '/x', search: '?a=1', body: { n: 1 } },
      { method: 'POST', path: '/y', search: '', body: { n: 2 } },
    ]);
  });

  it('exposes headers to the route callback', async () => {
    mockApi((call) => json({ h: call.headers.authorization }));
    const response = await fetch('http://x.test/api/x', {
      method: 'GET',
      headers: { Authorization: 'Bearer T' },
    });
    expect((await response.json()) as { h: string }).toEqual({ h: 'Bearer T' });
  });

  it('keeps rawBody readable and non-enumerable for a text body', async () => {
    const calls = mockApi(() => json({}));
    await fetch('http://x.test/api/text', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    const call = first(calls);
    expect(call.rawBody).toBe('hello');
    expect(Object.getOwnPropertyDescriptor(call, 'rawBody')?.enumerable).toBe(false);
    expect(Object.keys(call)).not.toContain('rawBody');
  });
});
