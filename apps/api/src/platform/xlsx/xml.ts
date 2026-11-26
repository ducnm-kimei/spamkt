import { SaxesParser } from 'saxes';
import { XlsxError } from './errors.js';

export interface XmlHandlers {
  open?(name: string, attrs: Readonly<Record<string, string>>): void;
  close?(name: string): void;
  text?(text: string): void;
}

const localName = (name: string) => name.slice(name.lastIndexOf(':') + 1);

export async function parseXml(
  chunks: AsyncIterable<Uint8Array>,
  handlers: XmlHandlers,
): Promise<void> {
  const parser = new SaxesParser();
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
    if (++depth > 64) throw new XlsxError('invalid_xml');
    handlers.open?.(localName(tag.name), { ...tag.attributes });
  });
  parser.on('closetag', (tag) => {
    handlers.close?.(localName(tag.name));
    depth--;
  });
  parser.on('text', (text) => handlers.text?.(text));
  parser.on('cdata', (text) => handlers.text?.(text));

  try {
    for await (const chunk of chunks) parser.write(decoder.decode(chunk, { stream: true }));
    parser.write(decoder.decode());
    parser.close();
  } catch (error) {
    if (error instanceof XlsxError) throw error;
    throw new XlsxError('invalid_xml');
  }
}
