import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

type Patch = {
  patchZproto: (source: string) => { source: string; changed: boolean };
  patchInstalled: (nodeModules: string) => number;
};
const load = async () => (await import(['../../patches/zca-zproto', 'mjs'].join('.'))) as Patch;

const GLUE = `const byName = {
        __wbindgen_is_function: (a) => typeof getObject(a) === "function",
        __wbindgen_is_object: (a) => 1,
    };
    let lastLength = 0;
    const passBytes = (data) => {
        const ptr = wasm.__wbindgen_export_2(data.length, 1) >>> 0;
        return ptr;
    };
    const free = () => {
        wasm.__wbindgen_export_1(ptr, len, 1);
    };`;

describe('zca-js libzproto glue patch (wasm import __wbindgen_error_new)', () => {
  it('adds the missing import once, keeping the rest of the glue', async () => {
    const { patchZproto } = await load();
    const first = patchZproto(GLUE);
    expect(first.changed).toBe(true);
    expect(first.source).toContain(
      '__wbindgen_error_new: (ptr, len) => addHeapObject(new Error(getString(ptr, len)))',
    );
    expect(first.source).toContain('__wbindgen_is_function: (a) => typeof getObject(a)');
    const second = patchZproto(first.source);
    expect(second.changed).toBe(false);
    expect(second.source).toBe(first.source);
  });

  it('picks the allocator exports by parameter count, not by their number', async () => {
    const { patchZproto } = await load();
    const { source } = patchZproto(GLUE);
    expect(source).toContain('const exportByArity = (n) =>');
    expect(source).toContain('exportByArity(2)(data.length, 1)'); // malloc(size, align)
    expect(source).toContain('exportByArity(3)(ptr, len, 1);'); // free(ptr, size, align)
    expect(source).not.toContain('wasm.__wbindgen_export_2(data.length');
    expect(source).not.toContain('wasm.__wbindgen_export_1(ptr, len, 1)');
  });

  it('does nothing when zca-js already implements both fixes', async () => {
    const { patchZproto } = await load();
    const upstream = `${GLUE}\n// __wbindgen_error_new exportByArity: shipped upstream`;
    expect(patchZproto(upstream)).toEqual({ source: upstream, changed: false });
  });

  it('fails loudly when the glue changed and the anchor is gone or ambiguous', async () => {
    const { patchZproto } = await load();
    expect(() => patchZproto('const other = 1;')).toThrow(/glue changed/);
    const noAlloc = GLUE.replace('wasm.__wbindgen_export_2(data.length, 1)', 'other()');
    expect(() => patchZproto(noAlloc)).toThrow(/glue changed/);
    expect(() => patchZproto(`${GLUE}\n${GLUE}`)).toThrow(/glue changed/);
  });

  it('patches the ESM and CJS files of an installed copy and is idempotent', async () => {
    const { patchInstalled } = await load();
    const root = mkdtempSync(join(tmpdir(), 'zca-patch-'));
    for (const rel of ['dist/sync/zproto.js', 'dist/cjs/sync/zproto.cjs']) {
      mkdirSync(join(root, 'zca-js', rel, '..'), { recursive: true });
      writeFileSync(join(root, 'zca-js', rel), GLUE);
    }
    expect(patchInstalled(root)).toBe(2);
    expect(readFileSync(join(root, 'zca-js/dist/cjs/sync/zproto.cjs'), 'utf8')).toContain(
      '__wbindgen_error_new',
    );
    expect(patchInstalled(root)).toBe(0);
  });
});
