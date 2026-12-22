// Build-time patch of zca-js 2.4.0 for Zalo's new libzproto WebAssembly module (22/12/2026).
//
// Zalo's current sync-v2-worker wasm imports `wbg.__wbindgen_error_new`, which zca-js 2.4.0's glue
// does not implement, so `api.syncMessages()` throws "libzproto is not compatible ... unknown import
// wbg.__wbindgen_error_new" before anything reaches the phone. The import is the standard
// wasm-bindgen one: build `new Error(message)` from a string in wasm memory.
//
// Only the missing function is added and the two allocator calls are made number-independent; nothing else of zca-js changes. Remove this file, its
// Dockerfile steps and its test once zca-js ships the fix: a newer glue may then report "already
// supported" or fail the build on a missing anchor. Pin and upgrade rules: ADR 0001.
//
// Usage: node patches/zca-zproto.mjs <node_modules directory>   (run after every `npm ci`)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IMPORT = '__wbindgen_error_new';
const ANCHOR = '__wbindgen_is_function: (a) =>';
const ADDED = `${IMPORT}: (ptr, len) => addHeapObject(new Error(getString(ptr, len))),\n        `;

// Second part: the new build also renumbered the allocator exports (`__wbindgen_export_N`). zca-js
// 2.4.0 hard-codes export_2 as malloc and export_1 as free, so with the new module it calls the wrong
// function and the wasm traps with "unreachable". The two are told apart by their parameter count
// (malloc(size, align) has 2, free(ptr, size, align) has 3), which does not depend on the numbering.
const ARITY = 'exportByArity';
const HELPER = `const ${ARITY} = (n) =>
        ["__wbindgen_export_1", "__wbindgen_export_2", "__wbindgen_export_3"]
            .map((k) => wasm[k])
            .find((f) => typeof f === "function" && f.length === n);
    `;
const STEPS = [
  { from: '    let lastLength = 0;', to: (m) => `    ${HELPER}${m.trimStart()}` },
  { from: 'wasm.__wbindgen_export_2(data.length, 1)', to: () => `${ARITY}(2)(data.length, 1)` },
  { from: 'wasm.__wbindgen_export_1(ptr, len, 1);', to: () => `${ARITY}(3)(ptr, len, 1);` },
];

const once = (source, text) => {
  const at = source.indexOf(text);
  return at < 0 || source.indexOf(text, at + 1) >= 0 ? -1 : at;
};

/** @returns {{ source: string, changed: boolean }}; throws when the glue no longer looks as expected. */
export function patchZproto(source) {
  let out = source;
  if (!out.includes(IMPORT)) {
    const at = once(out, ANCHOR);
    if (at < 0) {
      throw new Error(`zca-js zproto glue changed: anchor "${ANCHOR}" not found exactly once`);
    }
    out = out.slice(0, at) + ADDED + out.slice(at);
  }
  if (!out.includes(ARITY)) {
    for (const { from, to } of STEPS) {
      const at = once(out, from);
      if (at < 0) {
        throw new Error(`zca-js zproto glue changed: anchor "${from}" not found exactly once`);
      }
      out = out.slice(0, at) + to(from) + out.slice(at + from.length);
    }
  }
  return { source: out, changed: out !== source };
}

const FILES = ['zca-js/dist/sync/zproto.js', 'zca-js/dist/cjs/sync/zproto.cjs'];

export function patchInstalled(nodeModules) {
  let patched = 0;
  for (const rel of FILES) {
    const path = join(nodeModules, rel);
    if (!existsSync(path)) throw new Error(`zca-js file missing: ${path}`);
    const { source, changed } = patchZproto(readFileSync(path, 'utf8'));
    if (changed) writeFileSync(path, source);
    patched += changed ? 1 : 0;
  }
  return patched;
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file://').href) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: node zca-zproto.mjs <node_modules directory>');
  const count = patchInstalled(dir);
  // A build-time script run by the Dockerfile, outside the service: no @spamkt/logger here.
  // eslint-disable-next-line no-console
  console.log(`zca-zproto patch: ${count} file(s) patched${count ? '' : ' (already supported)'}`);
}
