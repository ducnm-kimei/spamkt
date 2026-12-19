import { Writable } from 'node:stream';
import { MediaError, PERMANENT_MEDIA_ERRORS, type MediaErrorCode } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  AVATAR_BACKOFF_MS,
  AVATAR_MAX_ATTEMPTS,
  classifyAvatarError,
  createAvatarLogger,
} from '../../src/modules/channel/avatar-fetch.job.js';
import { AvatarImageError } from '../../src/modules/chat/media/avatar-image.js';
import { MediaStorageError } from '../../src/platform/storage/media-storage.js';

const ALL_MEDIA_CODES: MediaErrorCode[] = [
  ...PERMANENT_MEDIA_ERRORS,
  'not_started',
  'http_error',
  'bad_response',
  'bad_content',
  'timeout',
  'fetch_failed',
];

describe('classifyAvatarError (S26-02b)', () => {
  it.each(ALL_MEDIA_CODES)(
    'MediaError %s keeps its code; permanent only if allow-listed',
    (code) => {
      expect(classifyAvatarError(new MediaError(code))).toEqual({
        code,
        permanent: PERMANENT_MEDIA_ERRORS.some((c) => c === code),
      });
    },
  );

  it('treats an undecodable image as permanent bad_image', () => {
    expect(classifyAvatarError(new AvatarImageError())).toEqual({
      code: 'bad_image',
      permanent: true,
    });
  });

  it('treats an invalid storage key as permanent and a storage failure as transient', () => {
    expect(classifyAvatarError(new MediaStorageError('invalid_key'))).toEqual({
      code: 'invalid_key',
      permanent: true,
    });
    expect(classifyAvatarError(new MediaStorageError('storage_failed'))).toEqual({
      code: 'storage_failed',
      permanent: false,
    });
  });

  it('treats anything else as transient processing_failed', () => {
    expect(classifyAvatarError(new Error('boom https://secret'))).toEqual({
      code: 'processing_failed',
      permanent: false,
    });
    expect(classifyAvatarError('x')).toEqual({ code: 'processing_failed', permanent: false });
  });

  it('produces codes the last_error CHECK accepts', () => {
    const errors = [
      ...ALL_MEDIA_CODES.map((c) => new MediaError(c)),
      new AvatarImageError(),
      new MediaStorageError('invalid_key'),
      new MediaStorageError('storage_failed'),
      new Error('x'),
    ];
    for (const e of errors) expect(classifyAvatarError(e).code).toMatch(/^[a-z_]{1,64}$/);
  });
});

describe('avatar backoff (S26-02b)', () => {
  it('has one delay for every retry before the last attempt, growing and bounded by a day', () => {
    expect(AVATAR_MAX_ATTEMPTS).toBe(8);
    expect(AVATAR_BACKOFF_MS).toHaveLength(AVATAR_MAX_ATTEMPTS - 1);
    expect(AVATAR_BACKOFF_MS[0]).toBe(60_000);
    for (let i = 1; i < AVATAR_BACKOFF_MS.length; i++)
      expect(AVATAR_BACKOFF_MS[i]!).toBeGreaterThanOrEqual(AVATAR_BACKOFF_MS[i - 1]!);
    expect(Math.max(...AVATAR_BACKOFF_MS)).toBe(86_400_000);
  });
});

describe('createAvatarLogger (S26-02b)', () => {
  const ID = '0198b0f0-0000-7000-8000-000000000003';
  function capture() {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    return { lines, logger: createAvatarLogger('info', destination) };
  }

  it('logs ids and a code only', () => {
    const { lines, logger } = capture();
    logger.warn('avatar.retry', { tenantId: ID, jobId: ID, avatarId: ID, code: 'timeout' });
    logger.warn('avatar.failed', { tenantId: ID, jobId: ID, avatarId: ID, code: 'bad_image' });
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain('https://');
      expect(line).not.toContain('tenants/');
    }
  });

  it('refuses a free-text code so a URL cannot leak through it', () => {
    const { lines, logger } = capture();
    logger.warn('avatar.failed', {
      tenantId: ID,
      jobId: ID,
      avatarId: ID,
      code: 'https://secret.zadn.vn/x',
    });
    expect(lines.join('')).not.toContain('secret.zadn.vn');
  });
});
