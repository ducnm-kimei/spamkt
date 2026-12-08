// Every URL of the App Router has exactly one page. A route group "(name)" adds no URL segment, so
// app/x/page.tsx and app/x/(group)/page.tsx both claim /x: next dev served the stale
// app/quan-tri/page.tsx (an empty Super Admin frame) instead of the tenant list in
// app/quan-tri/(console)/page.tsx. This scan fails on any such pair, in this app and the customer app.
import { readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PAGE = /^page\.(tsx|ts|jsx|js|mdx)$/;

function pagesOf(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return pagesOf(path);
    return PAGE.test(entry.name) ? [path] : [];
  });
}

/** The URL a page serves: route groups and parallel-route slots add no segment. */
function urlOf(appDir: string, page: string): string {
  const segments = relative(appDir, page)
    .split(sep)
    .slice(0, -1)
    .filter((s) => !/^\(.+\)$/.test(s) && !s.startsWith('@'));
  return `/${segments.join('/')}`;
}

function duplicates(appDir: string): Record<string, string[]> {
  const byUrl = new Map<string, string[]>();
  for (const page of pagesOf(appDir)) {
    const url = urlOf(appDir, page);
    byUrl.set(url, [...(byUrl.get(url) ?? []), relative(appDir, page)]);
  }
  return Object.fromEntries([...byUrl].filter(([, pages]) => pages.length > 1));
}

describe('App Router pages', () => {
  it.each([
    ['web', resolve(HERE, '../app')],
    ['customer-web', resolve(HERE, '../../customer-web/app')],
  ])('%s: no two pages serve the same URL', (_name, appDir) => {
    expect(pagesOf(appDir).length).toBeGreaterThan(0);
    expect(duplicates(appDir)).toEqual({});
  });

  it('the Super Admin root /quan-tri is the console tenant list', () => {
    const pages = pagesOf(resolve(HERE, '../app')).map((p) =>
      relative(resolve(HERE, '../app'), p).split(sep).join('/'),
    );
    expect(pages).toContain('quan-tri/(console)/page.tsx');
    expect(pages).not.toContain('quan-tri/page.tsx');
  });
});
