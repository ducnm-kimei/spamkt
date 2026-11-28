import { SaxesParser } from 'saxes';
import { XlsxError } from './errors.js';

export interface XmlHandlers {
  open?(name: string, attrs: Readonly<Record<string, string>>): void;
  close?(name: string): void;
  text?(text: string): void;
}

export interface XmlLimits {
  /** Total input bytes allowed for the whole part; unbounded when absent. */
  maxTotalBytes?: number;
  /** Elements allowed in the whole part; unbounded when absent. */
  maxElements?: number;
  /** `performance.now()` milliseconds after which feeding more input fails with `too_slow`. */
  deadline?: number;
}

/**
 * Input bytes allowed since the parser last emitted an element or text event. saxes buffers a
 * whole token (text, comment, CDATA, PI, name, attribute value, half-finished tag) in memory at
 * many heap bytes per input byte, so one token must stay small; a legal cell is at most 32767
 * characters.
 */
export const XML_MAX_PENDING_BYTES = 1024 * 1024;
/** Incoming chunks are fed in slices so one huge chunk cannot bypass the pending bound. */
const XML_SLICE_BYTES = 64 * 1024;

const localName = (name: string) => name.slice(name.lastIndexOf(':') + 1);

export async function parseXml(
  chunks: AsyncIterable<Uint8Array>,
  handlers: XmlHandlers,
  limits: XmlLimits = {},
): Promise<void> {
  const parser = new SaxesParser();
  const maxTotalBytes = limits.maxTotalBytes ?? Number.POSITIVE_INFINITY;
  const maxElements = limits.maxElements ?? Number.POSITIVE_INFINITY;
  const { deadline } = limits;
  let total = 0;
  let elements = 0;
  let pending = 0;
  let progressed = false;
  let depth = 0;
  let attributeCount = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  parser.on('error', () => {
    throw new XlsxError('invalid_xml');
  });
  parser.on('doctype', () => {
    throw new XlsxError('invalid_xml');
  });
  parser.on('opentagstart', () => {
    attributeCount = 0;
  });
  parser.on('attribute', () => {
    attributeCount++;
    if (attributeCount > 64) throw new XlsxError('invalid_xml');
  });
  parser.on('opentag', (tag) => {
    progressed = true;
    if (++depth > 64 || ++elements > maxElements) throw new XlsxError('invalid_xml');
    handlers.open?.(localName(tag.name), { ...tag.attributes });
  });
  parser.on('closetag', (tag) => {
    progressed = true;
    handlers.close?.(localName(tag.name));
    depth--;
  });
  parser.on('text', (text) => {
    progressed = true;
    handlers.text?.(text);
  });
  parser.on('cdata', (text) => {
    progressed = true;
    handlers.text?.(text);
  });

  const feed = (slice: Uint8Array) => {
    total += slice.byteLength;
    if (total > maxTotalBytes) throw new XlsxError('invalid_xml');
    // Reaching the deadline counts: a zero budget refuses before parsing anything.
    if (deadline !== undefined && performance.now() >= deadline) throw new XlsxError('too_slow');
    progressed = false;
    parser.write(decoder.decode(slice, { stream: true }));
    // After an event at most this slice is still unconsumed by an emitted token.
    pending = progressed ? slice.byteLength : pending + slice.byteLength;
    if (pending > XML_MAX_PENDING_BYTES) throw new XlsxError('invalid_xml');
  };

  try {
    for await (const chunk of chunks)
      for (let start = 0; start < chunk.byteLength; start += XML_SLICE_BYTES)
        feed(chunk.subarray(start, start + XML_SLICE_BYTES));
    parser.write(decoder.decode());
    parser.close();
  } catch (error) {
    if (error instanceof XlsxError) throw error;
    throw new XlsxError('invalid_xml');
  }
}
