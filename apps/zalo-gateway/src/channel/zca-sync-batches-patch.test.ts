// The patched SDK function itself, run against stubbed SDK modules: no network, no Zalo.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

type Patch = { patchSyncMessages: (source: string) => { source: string; changed: boolean } };
const load = async () =>
  (await import(['../../patches/zca-sync-batches', 'mjs'].join('.'))) as Patch;
// The package exports only its entry point: find its directory from that.
const sdk = dirname(createRequire(import.meta.url).resolve('zca-js'));
const dist = sdk.endsWith('cjs') ? dirname(sdk) : sdk;
const root = mkdtempSync(join(tmpdir(), 'zca-batches-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const STUBS: Record<string, string> = {
  'models/index.js': 'export const ThreadType = { User: 0, Group: 1 };',
  'utils.js': 'export const apiFactory = () => (make) => (ctx, api) => make(api, ctx);',
  'sync/zproto.js': 'export const loadZProto = async () => ({ generateKeyPair: () => ({}) });',
  'sync/proto.js': `export const SyncConversationType = { Group: 2 };
export const decodeConversationChunk = (c) => c;
export const decodeMessageChunk = (c) => c;`,
  'sync/session.js': `export const SyncDeviceStatus = {};
export const SyncTaskPriority = { High: 0, Low: 2 };
export const runSyncSession = (ctx, listener, zproto, key, settings) => ctx.run(settings);`,
};

interface Batch {
  conversations: { partition: string; messages: unknown[] }[];
  done: number;
  total: number;
}
async function patched() {
  const { patchSyncMessages } = await load();
  const original = readFileSync(join(dist, 'apis/syncMessages.js'), 'utf8');
  const result = patchSyncMessages(original);
  expect(patchSyncMessages(result.source).changed).toBe(false);
  for (const [file, body] of Object.entries({ ...STUBS, 'apis/sync.js': result.source })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), body);
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const mod = (await import(/* @vite-ignore */ pathToFileURL(join(root, 'apis/sync.js')).href)) as {
    syncMessagesFactory: (
      ctx: unknown,
      api: unknown,
    ) => (options: object) => Promise<{ conversations: unknown[] }>;
  };
  return mod.syncMessagesFactory;
}

/** 65 conversations, one message each; request `failAt` throws; the phone fails `unsent`. */
function fake(failAt = 0, unsent: string[] = [], absent: string[] = []) {
  const asked: string[][] = [];
  const ctx = {
    run: async (s: { type: string; queries: { partition: string }[] }) => {
      if (s.type === 'conversation') {
        const conversations = Array.from({ length: 65 }, (_, i) => ({
          convType: 1,
          convId: String(i),
          lastTs: i,
        }));
        return { chunks: [{ conversations }], errors: [] };
      }
      asked.push(s.queries.map((q) => q.partition));
      if (asked.length === failAt) throw new Error('socket closed');
      const partitions = s.queries
        .filter((q) => !absent.includes(q.partition))
        .map((q) => ({
          id: q.partition,
          messages: [{ globalId: q.partition, clientId: '1', timestamp: 1, senderId: 'u' }],
        }));
      const errors = s.queries
        .filter((q) => unsent.includes(q.partition))
        .map((q) => ({ partition: q.partition, code: 1 }));
      return { chunks: [{ partitions }], errors };
    },
  };
  const api = {
    listener: {},
    decryptGlobalID: async (ids: string[]) => ({
      data: Object.fromEntries(ids.map((id) => [id, `real-${id}`])),
    }),
  };
  return { ctx, api, asked };
}

describe('zca-js syncMessages batch patch', () => {
  it('hands over each request, keeps what arrived before a drop, and resumes after it', async () => {
    const factory = await patched();
    const got: string[] = [];
    const onBatch = async (b: Batch) => {
      expect(b.total).toBe(65);
      got.push(...b.conversations.filter((c) => c.messages.length).map((c) => c.partition));
    };
    const first = fake(2);
    await expect(factory(first.ctx, first.api)({ from: 0, onBatch })).rejects.toThrow('socket');
    expect(got).toHaveLength(30);

    const second = fake();
    const result = await factory(
      second.ctx,
      second.api,
    )({ from: 0, onBatch, skipPartitions: [...got] });
    expect(second.asked.map((a) => a.length)).toEqual([30, 5]);
    expect(new Set(got).size).toBe(65);
    expect(result.conversations).toEqual([]);
  });

  it('does not report a conversation the phone failed to send as delivered', async () => {
    const factory = await patched();
    const s = fake(0, ['oneone/1']);
    const partitions: string[] = [];
    let errors = 0;
    const result = await factory(
      s.ctx,
      s.api,
    )({
      from: 0,
      onBatch: async (b: Batch & { partitions: string[]; errors: unknown[] }) => {
        partitions.push(...b.partitions);
        errors += b.errors.length;
      },
    });
    expect(partitions).toHaveLength(64);
    expect(partitions).not.toContain('oneone/1');
    expect(errors).toBe(1);
    expect(result).toMatchObject({ errors: [] }); // counted once, with its batch
  });

  it('does not report as delivered what never arrived, error or not', async () => {
    const factory = await patched();
    const s = fake(0, [], ['oneone/2']);
    const partitions: string[] = [];
    await factory(
      s.ctx,
      s.api,
    )({
      from: 0,
      onBatch: async (b: Batch & { partitions: string[] }) => void partitions.push(...b.partitions),
    });
    expect(partitions).toHaveLength(64);
    expect(partitions).not.toContain('oneone/2');
  });

  it('returns everything at the end, as before, when no option is given', async () => {
    const factory = await patched();
    const s = fake();
    const result = await factory(s.ctx, s.api)({ from: 0 });
    expect(result.conversations).toHaveLength(65);
    expect(s.asked.map((a) => a.length)).toEqual([30, 30, 5]);
  });

  it('fails the build when the SDK no longer has the expected shape', async () => {
    const { patchSyncMessages } = await load();
    expect(() => patchSyncMessages('const other = 1;')).toThrow(/syncMessages changed/);
  });
});
