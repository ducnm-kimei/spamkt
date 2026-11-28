import { XlsxError, type XlsxLimits } from './errors.js';
import { parseXml } from './xml.js';

/** The longest `_xHHHH_` escape stands for one character. */
const ESCAPE_CHARS = 7;

export function decodeXstring(value: string): string {
  return value.replace(/_x([0-9A-Fa-f]{4})_/gu, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

const XML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

/** Escapes markup for element content and double-quoted attribute values. */
export function escapeXml(value: string): string {
  return value.replace(/[&<>"]/gu, (char) => XML_ESCAPES[char]!);
}

/** XML-safe element content that `decodeXstring` turns back into `value`. The order matters. */
export function encodeXstring(value: string): string {
  const literal = value.toWellFormed().replace(/_(?=x[0-9A-Fa-f]{4})/gu, '_x005F_');
  // Characters XML cannot carry, and CR, which an XML parser would turn into LF.
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const safe = literal.replace(/[\x00-\x08\x0B-\x1F\uFFFE\uFFFF]/gu, (char) => {
    const hex = char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    return `_x${hex}_`;
  });
  return escapeXml(safe);
}

/**
 * Appends raw (still escaped) text, failing as soon as its decoded form, after `used` characters
 * already kept, cannot fit in a cell. Callers check the exact length again after decoding.
 */
export function appendBounded(
  raw: string,
  more: string,
  maxChars: number,
  used = 0,
  row?: number,
  column?: number,
): string {
  if (used + Math.ceil((raw.length + more.length) / ESCAPE_CHARS) > maxChars)
    throw new XlsxError('cell_too_long', row, column);
  return raw + more;
}

/** True when text holds NUL or a lone surrogate, which no stored customer field may carry. */
export function hasInvalidCharacter(text: string): boolean {
  return text.includes('\u0000') || !text.isWellFormed();
}

/** Gathers the text of one `<si>` or `<is>`: every `<t>` except the phonetic hints in `<rPh>`. */
export function stringCollector(maxChars: number, row?: number, column?: number) {
  let value = '';
  let run: string | null = null;
  let phonetic = 0;
  return {
    open(name: string): void {
      if (name === 'rPh') phonetic++;
      else if (name === 't' && run !== null) throw new XlsxError('invalid_workbook', row, column);
      else if (name === 't' && phonetic === 0) run = '';
    },
    text(text: string): void {
      if (run !== null) run = appendBounded(run, text, maxChars, value.length, row, column);
    },
    close(name: string): void {
      if (name === 'rPh') phonetic--;
      else if (name === 't' && run !== null) {
        value += decodeXstring(run);
        run = null;
        if (value.length > maxChars) throw new XlsxError('cell_too_long', row, column);
      }
    },
    value: (): string => value,
  };
}

export async function readSharedStrings(
  chunks: AsyncIterable<Uint8Array>,
  limits: XlsxLimits,
  deadline?: number,
): Promise<string[]> {
  const strings: string[] = [];
  let depth = 0;
  let item: ReturnType<typeof stringCollector> | null = null;
  await parseXml(
    chunks,
    {
      open(name) {
        if (depth === 0 && name !== 'sst') throw new XlsxError('invalid_workbook');
        if (item) item.open(name);
        else if (depth === 1 && name === 'si') {
          if (strings.length >= limits.maxSharedStrings) throw new XlsxError('too_many_strings');
          item = stringCollector(limits.maxCellChars);
        }
        depth++;
      },
      text(text) {
        item?.text(text);
      },
      close(name) {
        depth--;
        if (item && depth === 1) {
          const value = item.value();
          if (hasInvalidCharacter(value)) throw new XlsxError('invalid_character');
          strings.push(value);
          item = null;
        } else item?.close(name);
      },
    },
    {
      maxTotalBytes: limits.maxPartBytes,
      maxElements: limits.maxElements,
      ...(deadline === undefined ? {} : { deadline }),
    },
  );
  return strings;
}
