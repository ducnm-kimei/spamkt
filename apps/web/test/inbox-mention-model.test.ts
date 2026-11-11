// S3-17f; US-INB-12; brainstorm §3.6; invariant 2: the pure @mention helpers of the note composer.
// The ids sent come only from people picked from the API's suggestions (the server checks again).
import { MENTION_MAX } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { activeMentionQuery, insertMention, mentionIdsIn } from '../lib/inbox/model';
import { uid } from './helpers/api-harness';

describe('activeMentionQuery', () => {
  it.each([
    { name: 'at the start', text: '@Hư', caret: 3, want: { start: 0, query: 'Hư' } },
    { name: 'bare @', text: '@', caret: 1, want: { start: 0, query: '' } },
    { name: 'after a space', text: 'Nhờ @Hư', caret: 7, want: { start: 4, query: 'Hư' } },
    { name: 'after a new line', text: 'a\n@Hư', caret: 5, want: { start: 2, query: 'Hư' } },
    {
      name: 'caret in the middle',
      text: 'Nhờ @Hương ạ',
      caret: 7,
      want: { start: 4, query: 'Hư' },
    },
    {
      name: 'a name with a space',
      text: '@Hương L',
      caret: 8,
      want: { start: 0, query: 'Hương L' },
    },
    { name: 'an e-mail does not trigger', text: 'a@b', caret: 3, want: null },
    { name: 'no @ before the caret', text: 'Xin chào @Hương', caret: 4, want: null },
    { name: 'a new line after the @', text: '@Hư\nabc', caret: 7, want: null },
    { name: 'more than 40 characters', text: `@${'a'.repeat(41)}`, caret: 42, want: null },
    {
      name: 'exactly 40 characters',
      text: `@${'a'.repeat(40)}`,
      caret: 41,
      want: { start: 0, query: 'a'.repeat(40) },
    },
  ])('$name', ({ text, caret, want }) => {
    expect(activeMentionQuery(text, caret)).toEqual(want);
  });
});

describe('insertMention', () => {
  it.each([
    { text: '@Hư', start: 0, caret: 3, want: { text: '@Hương ', caret: 7 } },
    { text: 'Nhờ @Hư xem', start: 4, caret: 7, want: { text: 'Nhờ @Hương  xem', caret: 11 } },
    { text: 'a\n@', start: 2, caret: 3, want: { text: 'a\n@Hương ', caret: 9 } },
  ])('replaces @query by @Tên and a space in "$text"', ({ text, start, caret, want }) => {
    expect(insertMention(text, start, caret, 'Hương')).toEqual(want);
  });
});

describe('mentionIdsIn', () => {
  const picked = (n: number, name: string) => ({ userId: uid(n), name });
  it.each([
    {
      name: 'still in the text',
      text: 'Nhờ @Hương xem',
      list: [picked(1, 'Hương')],
      want: [uid(1)],
    },
    { name: 'deleted from the text', text: 'Nhờ xem', list: [picked(1, 'Hương')], want: [] },
    {
      name: 'only the ones still there',
      text: '@Hương và @Hưng',
      list: [picked(1, 'Hương'), picked(2, 'Lan'), picked(3, 'Hưng')],
      want: [uid(1), uid(3)],
    },
    {
      name: 'the same person twice is one id',
      text: '@Hương @Hương',
      list: [picked(1, 'Hương'), picked(1, 'Hương')],
      want: [uid(1)],
    },
    {
      name: 'a space after the picked name still counts (names may hold spaces)',
      text: 'Nhờ @Lan Anh xem',
      list: [picked(1, 'Lan')],
      want: [uid(1)],
    },
    {
      name: 'the longest picked name wins at that @',
      text: 'Nhờ @Lan Anh xem',
      list: [picked(1, 'Lan'), picked(2, 'Lan Anh')],
      want: [uid(2)],
    },
    {
      name: 'a name followed by punctuation still counts',
      text: 'Cảm ơn @Lan, @Hương.',
      list: [picked(1, 'Lan'), picked(2, 'Hương')],
      want: [uid(1), uid(2)],
    },
    {
      name: 'a name followed by a letter or digit does not',
      text: '@Lan2 và @Lanh',
      list: [picked(1, 'Lan')],
      want: [],
    },
  ])('$name', ({ text, list, want }) => {
    expect(mentionIdsIn(text, list)).toEqual(want);
  });

  it('keeps at most MENTION_MAX ids', () => {
    const list = Array.from({ length: 12 }, (_, i) => picked(i + 1, `Tên${i + 1}x`));
    const text = list.map((p) => `@${p.name}`).join(' ');
    expect(mentionIdsIn(text, list)).toEqual(list.slice(0, MENTION_MAX).map((p) => p.userId));
  });
});
