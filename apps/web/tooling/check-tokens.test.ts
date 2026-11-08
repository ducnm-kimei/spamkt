// Regression tests for `make web-check` (tooling/check-tokens.mjs). Every case builds its own web root
// in a temporary directory, so the expectations are about observable output (file:line:col findings and
// the CLI exit code), not about the checker's regexes. tooling/ is never scanned, so the raw colours in
// this file do not trip the real check.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { findRawColors } from './check-tokens.mjs';

const CHECKER = fileURLToPath(new URL('./check-tokens.mjs', import.meta.url));
const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url));

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'check-tokens-'));
  tempDirs.push(dir);
  return dir;
}

/** Writes a fake web root: { 'app/page.tsx': '...' } (paths relative to the root). */
function webRoot(files: Record<string, string>): string {
  const root = tempDir();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

/** Findings as `file:line:col value`, sorted (directory order differs between file systems). */
function scan(files: Record<string, string>) {
  const { files: scanned, hits } = findRawColors(webRoot(files));
  return { scanned, hits: hits.map(({ where, value }) => `${where} ${value.trim()}`).sort() };
}

function run(args: string[], cwd = WEB_ROOT) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('findRawColors: raw colours are reported', () => {
  it('skips only the generated brand-colors module, not its neighbours', () => {
    const hex = "export const c = '#a53c75';";
    const { hits } = scan({
      'lib/generated/brand-colors.ts': hex,
      'lib/generated/other.ts': hex,
      'lib/brand-colors.ts': hex,
    });
    expect(hits).toEqual([
      'lib/brand-colors.ts:1:19 #a53c75',
      'lib/generated/other.ts:1:19 #a53c75',
    ]);
  });

  it('reports every hex length and case, with file:line:col', () => {
    const { hits } = scan({
      'app/page.tsx': [
        "const a = '#fff';",
        "const b = '#FFFF';",
        "const c = '#a1B2c3';",
        "const d = '#A1B2C3D4';",
      ].join('\n'),
    });
    expect(hits).toEqual([
      'app/page.tsx:1:12 #fff',
      'app/page.tsx:2:12 #FFFF',
      'app/page.tsx:3:12 #a1B2c3',
      'app/page.tsx:4:12 #A1B2C3D4',
    ]);
  });

  it('walks nested app, components and other folders', () => {
    const { scanned, hits } = scan({
      'app/(staff)/chat/[id]/page.tsx': "export const c = '#123';\n",
      'components/ui/button.tsx': "export const c = '#456';\n",
      'lib/theme/colors.ts': "export const c = '#789';\n",
      'app/layout.tsx': 'export const ok = 1;\n',
    });
    expect(scanned).toBe(4);
    expect(hits).toEqual([
      'app/(staff)/chat/[id]/page.tsx:1:19 #123',
      'components/ui/button.tsx:1:19 #456',
      'lib/theme/colors.ts:1:19 #789',
    ]);
  });

  it('reports colour functions everywhere except --color-* lines of app/globals.css', () => {
    const { hits } = scan({
      'app/globals.css': [
        '@theme {',
        '  --color-brand: oklch(52% 0.15 350);',
        '  --brand-shadow: rgb(0 0 0 / 10%);',
        '}',
        'body { color: hsl(0 0% 0%); }',
      ].join('\n'),
      'app/other.css': '.x { --color-brand: oklch(52% 0.15 350); }\n',
      'components/card.tsx': "export const s = { color: 'rgba(0, 0, 0, 0.5)' };\n",
    });
    expect(hits).toEqual([
      'app/globals.css:3:19 rgb(',
      'app/globals.css:5:15 hsl(',
      'app/other.css:1:21 oklch(',
      'components/card.tsx:1:28 rgba(',
    ]);
  });

  it('reports hex in stylesheets, including a colour value next to an id-like word', () => {
    const { hits } = scan({ 'app/x.css': '.a { color: #fade; }\n.b { border: 1px solid #000 }\n' });
    expect(hits).toEqual(['app/x.css:1:13 #fade', 'app/x.css:2:24 #000']);
  });

  it('reports hex in CSS written inside scripts (template literals, <style>)', () => {
    const { hits } = scan({
      'components/a.tsx': [
        'const css = `.a { color: #fff; }`;',
        'export const S = () => <style>{`.b { background: #000; border-color:#abc; }`}</style>;',
        'const styled = css`',
        '  color: #123;',
        '  fill: #456',
        '`;',
      ].join('\n'),
    });
    expect(hits).toEqual([
      'components/a.tsx:1:26 #fff',
      'components/a.tsx:2:50 #000',
      'components/a.tsx:2:69 #abc',
      'components/a.tsx:4:10 #123',
      'components/a.tsx:5:9 #456',
    ]);
  });

  it('reports Tailwind arbitrary colour values', () => {
    const { hits } = scan({
      'app/page.tsx':
        '<div className="bg-[red] text-[color:blue] border-t-[green] ring-offset-[pink] fill-[#abc]" />\n',
    });
    expect(hits).toEqual([
      'app/page.tsx:1:17 bg-[red]',
      'app/page.tsx:1:26 text-[color:blue]',
      'app/page.tsx:1:44 border-t-[green]',
      'app/page.tsx:1:61 ring-offset-[pink]',
      'app/page.tsx:1:86 #abc',
    ]);
  });

  it('reports named colours in style objects and CSS colour properties', () => {
    const { hits } = scan({
      'components/a.tsx':
        'const s = { color: \'red\', backgroundColor: "Navy", borderTopColor: `teal` };\n',
      'app/a.css':
        '.a { color: red; }\n.b { background-color: blue !important; }\n.c { fill: lime }\n',
    });
    expect(hits).toEqual([
      'app/a.css:1:6 color: red',
      'app/a.css:2:6 background-color: blue',
      'app/a.css:3:6 fill: lime',
      "components/a.tsx:1:13 color: 'red'",
      'components/a.tsx:1:27 backgroundColor: "Navy"',
      'components/a.tsx:1:52 borderTopColor: `teal`',
    ]);
  });

  it('reports hex in markup, data and manifest files', () => {
    const { hits } = scan({
      'public/icon.svg': '<svg><path fill="#000000"/></svg>\n',
      'public/site.webmanifest': '{ "theme_color": "#b03060" }\n',
      'messages/vi.json': '{ "x": "#abc" }\n',
      'docs/readme.md': 'Use #fff here\n',
    });
    expect(hits).toEqual([
      'docs/readme.md:1:5 #fff',
      'messages/vi.json:1:9 #abc',
      'public/icon.svg:1:18 #000000',
      'public/site.webmanifest:1:19 #b03060',
    ]);
  });
});

describe('findRawColors: things that are not raw colours', () => {
  it('ignores class private members', () => {
    const { hits } = scan({
      'lib/queue.ts': [
        'class Q {',
        '  #cafe = 1;',
        '  #bad;',
        '  #fed?: string;',
        '  #add(): void {}',
        '  static #bead = 2; readonly #face: number;',
        '  get #ace() { return 1; } async #fade() {}',
        '  get x() { return this.#cafe + this.#bad; }',
        '  has(o: object) { return #cafe in o; }',
        '}',
      ].join('\n'),
    });
    expect(hits).toEqual([]);
  });

  it('ignores href / to fragments, entities and id-like words', () => {
    const { hits } = scan({
      'app/page.tsx': [
        '<a href="#add">x</a>',
        '<Link href={"#bead"} />',
        "<Link to='#face' />",
        '<p>&#123;</p>',
        '<ul id="bead-list"><a href="/x">#bead-list</a></ul>',
        'const q = issue#123 + $#fff;',
      ].join('\n'),
    });
    expect(hits).toEqual([]);
  });

  it('ignores CSS id selectors', () => {
    const { hits } = scan({ 'app/x.css': '#add { margin: 0; }\n#fade{ padding: 0; }\n' });
    expect(hits).toEqual([]);
  });

  it('accepts theme token references and colour keywords', () => {
    const { hits } = scan({
      'app/x.css': [
        '.a { color: var(--color-ink); background-color: transparent; }',
        '.b { fill: currentColor; stroke: none; }',
      ].join('\n'),
      'components/a.tsx': [
        "const s = { color: 'var(--color-ink)', background: 'inherit' };",
        '<div className="bg-surface text-ink bg-[var(--color-brand)] bg-[transparent]" />',
        '<p className="text-[larger] border-[thin] outline-[medium] shadow-[inset]" />',
      ].join('\n'),
    });
    expect(hits).toEqual([]);
  });

  it('skips dependencies, build output, tooling, hidden folders and other file types', () => {
    const { scanned, hits } = scan({
      'node_modules/pkg/a.css': '.a { color: #fff; }\n',
      '.next/static/a.js': "const a = '#fff';\n",
      'tooling/fixture.ts': "const a = '#fff';\n",
      'dist/a.js': "const a = '#fff';\n",
      'coverage/a.html': '<p style="color:#fff"></p>\n',
      'out/index.html': '<p style="color:#fff"></p>\n',
      'playwright-report/index.html': '<p style="color:#fff"></p>\n',
      'test-results/run.json': '{ "c": "#fff" }\n',
      '.turbo/a.json': '{ "c": "#fff" }\n',
      'app/notes.txt': '#fff\n',
      'app/page.tsx': 'export default 1;\n',
    });
    expect(scanned).toBe(1);
    expect(hits).toEqual([]);
  });
});

// Each case spawns node or npm; allow for a slow CI runner.
describe('check-tokens CLI', { timeout: 30_000 }, () => {
  it('exits 0 on a clean web root', () => {
    const root = webRoot({ 'app/page.tsx': 'export default 1;\n' });
    const result = run([CHECKER, root]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('scanned 1 file(s), found 0 raw colour(s)');
  });

  it('exits 1 and prints one diagnostic per finding', () => {
    const root = webRoot({ 'app/page.tsx': "const a = '#fff';\nconst b = { color: 'red' };\n" });
    const result = run([CHECKER, root]);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split('\n')).toEqual([
      'app/page.tsx:1:12: raw colour #fff; use a theme token from app/globals.css',
      "app/page.tsx:2:13: raw colour color: 'red'; use a theme token from app/globals.css",
    ]);
    expect(result.stdout).toContain('found 2 raw colour(s)');
  });

  it('exits 1 when it scanned no file (wrong root)', () => {
    const result = run([CHECKER, tempDir()]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('scanned 0 file(s)');
  });

  it('still runs when started through a symlinked path', () => {
    const linkDir = tempDir();
    symlinkSync(dirname(CHECKER), join(linkDir, 'tooling'));
    symlinkSync(CHECKER, join(linkDir, 'check.mjs'));
    const dirty = webRoot({ 'app/page.tsx': "const a = '#fff';\n" });
    for (const entry of [
      join(linkDir, 'tooling', 'check-tokens.mjs'),
      join(linkDir, 'check.mjs'),
    ]) {
      const result = run([entry, dirty]);
      expect(result.status, entry).toBe(1);
      expect(result.stderr).toContain('app/page.tsx:1:12: raw colour #fff');
    }
  });

  it('does nothing but export when imported', () => {
    const code = `import(${JSON.stringify(CHECKER)}).then((m) => console.log(typeof m.findRawColors))`;
    const result = run(['--input-type=module', '-e', code, tempDir()]);
    expect(result).toMatchObject({ status: 0, stdout: 'function\n', stderr: '' });
  });

  it('propagates the exit code through the npm script make web-check runs', () => {
    const dirty = webRoot({ 'app/page.tsx': "const a = '#fff';\n" });
    const npm = spawnSync('npm', ['run', '--silent', 'check:tokens', '--', dirty], {
      cwd: WEB_ROOT,
      encoding: 'utf8',
    });
    expect(npm.status).toBe(1);
    expect(npm.stderr).toContain('app/page.tsx:1:12: raw colour #fff');
  });
});

describe('manual theme token regressions', () => {
  it('accepts alpha shadow tokens and reports ordinary CSS and component colours', () => {
    const { hits } = scan({
      'app/globals.css': [
        '@theme {',
        '  --color-shadow: oklch(25% 0.03 340 / 5%);',
        '}',
        '.card { box-shadow: 0 3px 8px oklch(25% 0.03 340 / 5%); }',
      ].join('\n'),
      'components/example.tsx': '<div className="bg-[red]" style={{ color: "red" }} />',
    });
    expect(hits).toHaveLength(3);
    expect(hits.some((hit) => hit.startsWith('app/globals.css:2:'))).toBe(false);
    expect(hits.some((hit) => hit.startsWith('app/globals.css:4:'))).toBe(true);
    expect(hits.filter((hit) => hit.startsWith('components/example.tsx:'))).toHaveLength(2);
  });
});
