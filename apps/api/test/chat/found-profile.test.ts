// S34-02b (CLAUDE.md invariants 5, 7, 10): the name and photo shown for a phone lookup. The gateway
// answer and the CDN are fakes (no network, no Redis); the image work is real.
import type { MediaFetch, ZaloProfileReply } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import { foundProfile } from '../../src/modules/chat/outreach/found-profile.js';

const CDN = 'https://s120-ava-talk.zadn.vn/a/hoa.jpg';
const SIGNED = 'https://files.spa.vn/signed';
const redis = {} as Redis;

const reply = (over: Partial<Extract<ZaloProfileReply, { status: 'found' }>> = {}) =>
  ({
    status: 'found',
    phone: null,
    globalId: null,
    avatarUrl: CDN,
    displayName: 'Hoa 0901234567',
    ...over,
  }) satisfies ZaloProfileReply;

function setup(options: { reply?: ZaloProfileReply | null | Error; image?: Uint8Array | Error }) {
  const calls = { profile: 0, cdn: 0 };
  const fetch: MediaFetch = async () => {
    calls.cdn += 1;
    const { image } = options;
    if (image === undefined || image instanceof Error) throw image ?? new Error('no image');
    return {
      status: 200,
      redirected: false,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
      body: new Blob([new Uint8Array(image)]).stream() as ReadableStream<Uint8Array>,
    };
  };
  const run = (local: { displayName: string | null; storageKey: string | null }) =>
    foundProfile(
      {
        redis,
        storage: { createReadUrl: async () => SIGNED },
        fetch,
        request: async () => {
          calls.profile += 1;
          if (options.reply instanceof Error) throw options.reply;
          return options.reply ?? null;
        },
      },
      { tenantId: uuidv7(), accountId: uuidv7(), uid: 'uid-1', local },
    );
  return { calls, run };
}
const png = () =>
  sharp({ create: { width: 32, height: 32, channels: 3, background: '#a03060' } })
    .png()
    .toBuffer();
const NOTHING = { displayName: null, storageKey: null };

describe('foundProfile', () => {
  it('uses what is stored without asking Zalo', async () => {
    const { calls, run } = setup({ reply: reply() });
    expect(await run({ displayName: ' Chi Hoa ', storageKey: 'key' })).toEqual({
      rawName: 'Chi Hoa',
      displayName: 'Chi Hoa',
      avatarUrl: SIGNED,
    });
    expect(calls).toEqual({ profile: 0, cdn: 0 });
  });

  it('inlines the photo, never the CDN link, and masks a phone in the name', async () => {
    const { run } = setup({ reply: reply(), image: await png() });
    const profile = await run(NOTHING);
    expect(profile.rawName).toBe('Hoa 0901234567');
    expect(profile.displayName).not.toContain('0901234567');
    expect(profile.avatarUrl).toMatch(/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/);
    expect(JSON.stringify(profile)).not.toContain('zadn.vn');
  });

  it('keeps the stored name when only the photo is missing', async () => {
    const { calls, run } = setup({ reply: reply({ avatarUrl: null }) });
    const profile = await run({ displayName: 'Chi Hoa', storageKey: null });
    expect(profile).toMatchObject({ displayName: 'Chi Hoa', avatarUrl: null });
    expect(calls).toEqual({ profile: 1, cdn: 0 });
  });

  it.each([
    ['no answer', { reply: null }],
    ['a failing gateway', { reply: new Error('redis down') }],
    ['no such profile', { reply: { status: 'missing' as const } }],
  ])('answers nothing for %s', async (_name, options) => {
    expect(await setup(options).run(NOTHING)).toEqual({
      rawName: null,
      displayName: null,
      avatarUrl: null,
    });
  });

  it.each([
    ['a failing download', new Error('cdn down')],
    ['a body that is no image', new TextEncoder().encode('not an image')],
  ])('keeps the name on %s', async (_name, image) => {
    const profile = await setup({ reply: reply(), image }).run(NOTHING);
    expect(profile).toMatchObject({ rawName: 'Hoa 0901234567', avatarUrl: null });
  });
});
