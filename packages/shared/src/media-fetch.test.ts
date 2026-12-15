import { describe, expect, it } from 'vitest';
import {
  allowedMediaUrl,
  MediaError,
  PERMANENT_MEDIA_ERRORS,
  safeContentType,
  sniffMediaType,
  type MediaErrorCode,
} from './media-fetch.ts';

const ascii = (value: string) => new TextEncoder().encode(value);
const ftyp = (brand: string) => ascii(`\0\0\0\x18ftyp${brand}`);
const fixtures: [Uint8Array, string][] = [
  [new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg'],
  [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
  ...['GIF87a', 'GIF89a'].map((s): [Uint8Array, string] => [ascii(s), 'image/gif']),
  [ascii('RIFF0000WEBP'), 'image/webp'],
  ...['heic', 'heix', 'hevc', 'hevx'].map((b): [Uint8Array, string] => [ftyp(b), 'image/heic']),
  ...['mif1', 'msf1'].map((b): [Uint8Array, string] => [ftyp(b), 'image/heif']),
  [ftyp('qt  '), 'video/quicktime'],
  [ftyp('3gp6'), 'video/3gpp'],
  [ftyp('M4A '), 'audio/mp4'],
  [ftyp('isom'), 'video/mp4'],
  [new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'video/webm'],
  ...[0xf1, 0xf9].map((b): [Uint8Array, string] => [new Uint8Array([0xff, b]), 'audio/aac']),
  [ascii('ID3'), 'audio/mpeg'],
  ...[0xfb, 0xf3, 0xf2].map((b): [Uint8Array, string] => [new Uint8Array([0xff, b]), 'audio/mpeg']),
  [ascii('OggS'), 'audio/ogg'],
  [ascii('RIFF0000WAVE'), 'audio/wav'],
  [ascii('%PDF-'), 'application/pdf'],
  [new Uint8Array([0, 1, 2, 255]), 'application/octet-stream'],
  [new Uint8Array(), 'application/octet-stream'],
];

describe('shared media helpers', () => {
  it.each(fixtures)('identifies %j as %s', (bytes, expected) => {
    const type = sniffMediaType(bytes);
    expect(type).toBe(expected);
    if (type !== 'application/octet-stream') expect(safeContentType(type)).toBe(type);
  });

  it('exports permanent errors as valid stable codes', () => {
    const codes: readonly MediaErrorCode[] = PERMANENT_MEDIA_ERRORS;
    expect(codes).toEqual([
      'invalid_ref',
      'invalid_options',
      'host_not_allowed',
      'address_not_allowed',
      'redirect_refused',
      'too_large',
      'scope_mismatch',
    ]);
    for (const code of codes) expect(new MediaError(code).message).toBe(code);
  });

  it.each(['https://zdn.vn.evil.com/a', 'https://x.zdn.vn:8443/a', 'https://127.0.0.1/a'])(
    'refuses %s',
    (url) => expect(allowedMediaUrl(url)).toBeNull(),
  );
  // Hosts observed for real: spike (photo/voice zdn.vn, video dlmd.me), S2-20 B5 (share.file
  // from `file-stal-NN.dlfl.vn`) and sticker images (`zalo-api.zadn.vn`, WSM S14-14).
  it.each([
    'https://photo-stal-27.zdn.vn/a.jpg',
    'https://video-stal-46.dlmd.me/a.mp4',
    'https://f2-voice-aac-dl.zdn.vn/a.aac',
    'https://file-stal-12.dlfl.vn/a.pdf',
    'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=1&size=130',
  ])('allows %s', (url) => expect(allowedMediaUrl(url)).toBe(url));
  it.each(['https://dlfl.vn.evil.com/a', 'https://evildlfl.vn/a', 'https://x.dlfl.vn:8443/a'])(
    'refuses look-alike %s',
    (url) => expect(allowedMediaUrl(url)).toBeNull(),
  );
  it('strips fragments', () => {
    expect(allowedMediaUrl('https://f1.zdn.vn/a#x')).toBe('https://f1.zdn.vn/a');
  });
});
