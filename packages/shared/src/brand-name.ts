// Brand name helpers (S23-02a): one place that turns a stored tenant name into the strings the
// public brand routes, the web manifest and the initial-letter icon need. Pure; every length is
// counted in graphemes. `<>&"` are kept as they are: the render layer escapes them.

const segmenter = new Intl.Segmenter('vi', { granularity: 'grapheme' });
const graphemes = (text: string): string[] => Array.from(segmenter.segment(text), (s) => s.segment);

export const BRAND_SHORT_NAME_MAX = 12;

/** The name as shown: NFC, one space between words, no control/format characters; null if empty. */
export function brandDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw
    .normalize('NFC')
    .replace(/[\s\p{Z}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  return name === '' ? null : name;
}

/** The home-screen label: the name if it fits 12 graphemes, else its leading words that fit. */
export function brandShortName(raw: string): string | null {
  const name = brandDisplayName(raw);
  if (name === null) return null;
  if (graphemes(name).length <= BRAND_SHORT_NAME_MAX) return name;
  const words = name.split(' ');
  let out = '';
  for (const word of words) {
    const next = out === '' ? word : `${out} ${word}`;
    if (graphemes(next).length > BRAND_SHORT_NAME_MAX) break;
    out = next;
  }
  if (out !== '') return out;
  return graphemes(words[0]!).slice(0, BRAND_SHORT_NAME_MAX).join('');
}

/** The first letter or digit of the name, upper-cased (vi); null when there is none. */
export function brandInitial(raw: string): string | null {
  const name = brandDisplayName(raw);
  if (name === null) return null;
  const g = graphemes(name).find((part) => /^[\p{L}\p{N}]/u.test(part));
  if (g === undefined) return null;
  const up = g.toLocaleUpperCase('vi');
  return graphemes(up).length === 1 ? up : g;
}
