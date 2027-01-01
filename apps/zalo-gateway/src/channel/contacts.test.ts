// Contact discovery uses synthetic SDK answers only; no network or real Zalo.
import { describe, expect, it, vi } from 'vitest';
import {
  ALIAS_PAGE_SIZE,
  CONTACT_CALL_GAP_MS,
  FRIEND_MAX_PAGES,
  FRIEND_PAGE_SIZE,
  GROUP_MAX,
  collectContacts,
  parseAliases,
  parseFriends,
  parseGroupIds,
  parseGroupInfo,
} from './contacts.js';
import { ZcaPortError } from './zca-port.js';

type Source = Parameters<typeof collectContacts>[0];
const friends = (count: number, start = 0) =>
  Array.from({ length: count }, (_, i) => ({
    userId: `u-${start + i}`,
    displayName: `User ${start + i}`,
    isFr: 1,
  }));
const groupIds = (count: number) => Array.from({ length: count }, (_, i) => `g-${i}`);
const groupList = (ids: string[]) => ({
  gridVerMap: Object.fromEntries(ids.map((id) => [id, '1'])),
});
const groupInfo = (ids: string[]) => ({
  gridInfoMap: Object.fromEntries(
    ids.map((id) => [id, { groupId: id, name: `Group ${id}`, totalMember: 2 }]),
  ),
});

function setup(pages: unknown[] = [], aliasPages?: unknown[]) {
  const calls: string[] = [];
  const source = {
    friendsPage: vi.fn<Source['friendsPage']>(async (page, count) => {
      calls.push(`friends:${page}:${count}`);
      return pages[page - 1] ?? [];
    }),
    aliasesPage: undefined as ((page: number, count: number) => Promise<unknown>) | undefined,
    groupIds: vi.fn<Source['groupIds']>(async () => {
      calls.push('groups');
      return groupList([]);
    }),
    groupInfo: vi.fn<Source['groupInfo']>(async (ids) => {
      calls.push(`info:${ids.length}`);
      return groupInfo(ids);
    }),
  };
  if (aliasPages !== undefined) {
    source.aliasesPage = vi.fn(async (page: number, count: number) => {
      calls.push(`aliases:${page}:${count}`);
      return aliasPages[page - 1] ?? { items: [] };
    });
  }
  const sleep = vi.fn(async (ms: number) => {
    calls.push(`sleep:${ms}`);
  });
  return {
    source,
    sleep,
    calls,
    collect: () => collectContacts(source, { sleep, pageSize: 200, maxPages: 50 }),
  };
}

describe('parseFriends', () => {
  it('copies only approved fields and the phone as E.164', () => {
    const parsed = parseFriends([
      {
        userId: 'u-1',
        displayName: ' User ',
        globalId: 'G_1',
        isFr: 1,
        phoneNumber: '84912345678',
      },
    ]);
    expect(parsed).toEqual({
      users: [
        {
          kind: 'user',
          externalId: 'u-1',
          displayName: 'User',
          globalId: 'G_1',
          isFriend: true,
          phone: '+84912345678',
          avatarUrl: null,
        },
      ],
      dropped: 0,
      invalidEntries: 0,
      count: 1,
    });
    expect(parsed.users[0]).not.toHaveProperty('phoneNumber');
  });

  it.each([undefined, null, '', '123', 84912345678, 'abc'])('omits an unusable phone %j', (v) => {
    expect(parseFriends([{ userId: 'u-1', phoneNumber: v }]).users[0]).not.toHaveProperty('phone');
  });

  it('loses only the phone to a throwing phoneNumber getter', () => {
    const phone = vi.fn(() => {
      throw new Error('84912345678');
    });
    const entry = Object.defineProperty({ userId: 'u-1' }, 'phoneNumber', {
      get: phone,
      enumerable: true,
    });
    const parsed = parseFriends([entry]);
    expect(parsed).toMatchObject({ dropped: 0, invalidEntries: 0 });
    expect(parsed.users).toHaveLength(1);
    expect(parsed.users[0]).not.toHaveProperty('phone');
    expect(JSON.stringify(parsed)).not.toContain('84912345678');
  });

  it.each([
    { label: 'friend', entry: { userId: 'u-1', isFr: 1 }, expected: true },
    { label: 'not a friend', entry: { userId: 'u-1', isFr: 0 }, expected: false },
    { label: 'missing', entry: { userId: 'u-1' }, expected: false },
    { label: 'other number', entry: { userId: 'u-1', isFr: 2 }, expected: false },
    { label: 'string', entry: { userId: 'u-1', isFr: '1' }, expected: false },
  ])('derives friendship from isFr: $label', ({ entry, expected }) => {
    expect(parseFriends([entry]).users).toEqual([
      {
        kind: 'user',
        externalId: 'u-1',
        displayName: null,
        globalId: null,
        isFriend: expected,
        avatarUrl: null,
      },
    ]);
  });

  it.each([undefined, null, 1, '', 'bad id', 'u'.repeat(65), 'u\u0000-1'])(
    'drops invalid uid %j',
    (userId) => {
      expect(parseFriends([{ userId }])).toEqual({
        users: [],
        dropped: 1,
        invalidEntries: 1,
        count: 1,
      });
    },
  );

  it('counts bad entries, preserves raw length and keeps the first duplicate', () => {
    expect(
      parseFriends([
        null,
        { userId: 'bad/id' },
        { userId: 'u-1', displayName: '', zaloName: ' ', globalId: 'bad+id' },
        { userId: 'u-1', displayName: 'Later' },
      ]),
    ).toEqual({
      users: [
        {
          kind: 'user',
          externalId: 'u-1',
          displayName: null,
          globalId: null,
          isFriend: false,
          avatarUrl: null,
        },
      ],
      dropped: 2,
      invalidEntries: 2,
      count: 4,
    });
  });

  it.each([
    [' Name ', undefined, 'Name'],
    [' ', ' Fallback ', 'Fallback'],
    [undefined, ' Fallback ', 'Fallback'],
    ['', '', null],
    ['😀'.repeat(200), undefined, '😀'.repeat(200)],
    ['😀'.repeat(201), undefined, null],
  ])('normalizes displayName %j and zaloName %j', (displayName, zaloName, expected) => {
    expect(parseFriends([{ userId: 'u-1', displayName, zaloName }]).users[0]?.displayName).toBe(
      expected,
    );
  });

  it.each([
    ['G_1-', 'G_1-'],
    ['g'.repeat(128), 'g'.repeat(128)],
    ['', null],
    ['g'.repeat(129), null],
    ['bad+id', null],
    ['G\u00001', null],
    [1, null],
    [null, null],
  ])('validates globalId %j', (globalId, expected) => {
    expect(parseFriends([{ userId: 'u-1', globalId }]).users[0]?.globalId).toBe(expected);
  });

  it.each(['displayName', 'zaloName'] as const)('drops a NUL-bearing %s and counts it', (field) => {
    const parsed = parseFriends([{ userId: 'u-1', [field]: 'Bad\u0000name', isFr: 1 }]);
    expect(parsed).toEqual({
      users: [
        {
          kind: 'user',
          externalId: 'u-1',
          displayName: null,
          globalId: null,
          isFriend: true,
          avatarUrl: null,
        },
      ],
      dropped: 1,
      invalidEntries: 0,
      count: 1,
    });
    expect(JSON.stringify(parsed)).not.toContain('\\u0000');
  });

  it.each([null, undefined, {}, 'friends', 7])('handles a non-array answer %j', (raw) => {
    expect(parseFriends(raw)).toEqual({ users: [], dropped: 0, invalidEntries: 0, count: 0 });
  });

  it('drops a hostile entry without losing the next user or exposing its error', () => {
    const parsed = parseFriends([
      {
        get userId() {
          throw new Error('84912345678');
        },
      },
      { userId: 'u-1' },
    ]);
    expect(parsed.dropped).toBe(1);
    expect(parsed.invalidEntries).toBe(1);
    expect(parsed.users).toHaveLength(1);
    expect(JSON.stringify(parsed)).not.toContain('84912345678');
  });
});

const AVATAR = 'https://s120-ava-talk.zadn.vn/a/b/c.jpg?x=1';
const BAD_AVATARS = [
  'http://s120-ava-talk.zadn.vn/a.jpg',
  'https://evilzdn.vn/a.jpg',
  'https://s120-ava-talk.zadn.vn:8443/a.jpg',
  42,
  {},
  null,
  '',
];

describe('avatar URLs (S26-01)', () => {
  it('keeps a valid friend avatar (fragment dropped) and nulls an absent or invalid one', () => {
    const parsed = parseFriends([
      { userId: 'u-1', avatar: `${AVATAR}#frag` },
      { userId: 'u-2' },
      ...BAD_AVATARS.map((avatar, i) => ({ userId: `b-${i}`, avatar })),
    ]);
    expect(parsed.users[0]?.avatarUrl).toBe(AVATAR);
    expect(parsed.users.slice(1).map((u) => u.avatarUrl)).toEqual(
      Array.from({ length: 1 + BAD_AVATARS.length }, () => null),
    );
    // Reading the avatar never changes the counters.
    expect(parsed).toMatchObject({ dropped: 0, invalidEntries: 0, count: 2 + BAD_AVATARS.length });
  });

  it('keeps the friend, with a null avatar, when the avatar getter throws', () => {
    const entry = {
      userId: 'u-1',
      displayName: 'Lan',
      isFr: 1,
      get avatar(): unknown {
        throw new Error(AVATAR);
      },
    };
    const parsed = parseFriends([entry]);
    expect(parsed.users).toEqual([
      {
        kind: 'user',
        externalId: 'u-1',
        displayName: 'Lan',
        globalId: null,
        isFriend: true,
        avatarUrl: null,
      },
    ]);
    expect(parsed).toMatchObject({ dropped: 0, invalidEntries: 0 });
    expect(JSON.stringify(parsed)).not.toContain('zadn.vn');
  });

  const groupOf = (fields: Record<string, unknown>) =>
    parseGroupInfo({ gridInfoMap: { g1: { groupId: 'g1', name: 'G', ...fields } } });

  it('prefers a valid group avt, falls back to fullAvt, and gives null when neither is valid', () => {
    expect(groupOf({ avt: AVATAR, fullAvt: 'https://other.zadn.vn/x.jpg' })?.[0]?.avatarUrl).toBe(
      AVATAR,
    );
    expect(groupOf({ avt: 'http://x.zadn.vn/a.jpg', fullAvt: AVATAR })?.[0]?.avatarUrl).toBe(
      AVATAR,
    );
    expect(groupOf({ fullAvt: AVATAR })?.[0]?.avatarUrl).toBe(AVATAR);
    expect(groupOf({ avt: 'http://x.zadn.vn/a.jpg', fullAvt: 12 })?.[0]?.avatarUrl).toBeNull();
    expect(groupOf({})?.[0]?.avatarUrl).toBeNull();
  });

  it('tries fullAvt when the avt getter throws and keeps the group', () => {
    // No spread: it would evaluate the getter before parseGroupInfo sees the entry.
    const entry = {
      groupId: 'g1',
      name: 'G',
      get avt(): unknown {
        throw new Error(AVATAR);
      },
      fullAvt: AVATAR,
    };
    const result = parseGroupInfo({ gridInfoMap: { g1: entry } });
    expect(result).toHaveLength(1);
    expect(result?.[0]?.avatarUrl).toBe(AVATAR);
  });

  it('carries the avatars through collectContacts', async () => {
    const s = setup([
      [
        { userId: 'u-1', isFr: 1, avatar: AVATAR },
        { userId: 'u-2', isFr: 1 },
      ],
    ]);
    s.source.groupIds.mockResolvedValue(groupList(['g1']));
    s.source.groupInfo.mockResolvedValue({
      gridInfoMap: {
        g1: {
          groupId: 'g1',
          name: 'G',
          totalMember: 3,
          avt: 'http://x.zadn.vn/a',
          fullAvt: AVATAR,
        },
      },
    });
    const result = await s.collect();
    expect(result.users.map((u) => u.avatarUrl)).toEqual([AVATAR, null]);
    expect(result.groups.map((g) => g.avatarUrl)).toEqual([AVATAR]);
  });
});

describe('group parsing', () => {
  it('filters invalid group ids and caps the valid list', () => {
    const ids = groupIds(GROUP_MAX + 1);
    expect(parseGroupIds(groupList(['bad/id', ...ids]))).toEqual(ids.slice(0, GROUP_MAX));
  });

  it.each([[null], [[]], [{}], [{ gridVerMap: null }], [{ gridVerMap: [] }]])(
    'rejects a malformed group list %j',
    (raw) => expect(parseGroupIds(raw)).toBeNull(),
  );

  it.each([
    [0, 0],
    [2, 2],
    [2_147_483_647, 2_147_483_647],
    [2_147_483_648, null],
    [Number.MAX_SAFE_INTEGER, null],
    [-1, null],
    [1.5, null],
    ['2', null],
    [Infinity, null],
    [null, null],
  ])('normalizes member count %j', (totalMember, expected) => {
    expect(
      parseGroupInfo({ gridInfoMap: { g1: { groupId: 'g1', name: ' Group ', totalMember } } }),
    ).toEqual([
      {
        kind: 'group',
        externalId: 'g1',
        displayName: 'Group',
        memberCount: expected,
        avatarUrl: null,
      },
    ]);
  });

  it('uses the code point limit for group names', () => {
    expect(
      parseGroupInfo({ gridInfoMap: { g1: { groupId: 'g1', name: '😀'.repeat(200) } } }),
    ).toEqual([
      {
        kind: 'group',
        externalId: 'g1',
        displayName: '😀'.repeat(200),
        memberCount: null,
        avatarUrl: null,
      },
    ]);
  });

  it('keeps a group with an invalid NUL-bearing name as unnamed', () => {
    expect(
      parseGroupInfo({ gridInfoMap: { g1: { groupId: 'g1', name: 'Bad\u0000name' } } }),
    ).toEqual([
      { kind: 'group', externalId: 'g1', displayName: null, memberCount: null, avatarUrl: null },
    ]);
  });

  it.each([null, {}, { gridInfoMap: [] }, { gridInfoMap: { g1: null } }])(
    'rejects malformed group info %j',
    (raw) => expect(parseGroupInfo(raw)).toBeNull(),
  );

  it('rejects invalid group ids and mismatched map entries', () => {
    expect(parseGroupInfo({ gridInfoMap: { 'bad/id': { groupId: 'bad/id' } } })).toBeNull();
    expect(parseGroupInfo({ gridInfoMap: { g1: { groupId: 'g2' } } })).toBeNull();
    expect(parseGroupIds(groupList(['g\u00001', 'g1']))).toEqual(['g1']);
    expect(parseGroupInfo(groupInfo(['g\u00001']))).toBeNull();
  });
});

describe('collectContacts', () => {
  it('asks for page 1 on the first call', async () => {
    const s = setup([friends(1)]);
    const result = await s.collect();
    expect(s.source.friendsPage).toHaveBeenNthCalledWith(1, 1, 200);
    expect(result.users).toHaveLength(1);
    expect(result.usersComplete).toBe(true);
  });

  it('collects 200 then 3 friends and sleeps between every SDK call', async () => {
    const s = setup([friends(200), friends(3, 200)]);
    const result = await s.collect();
    expect(s.source.friendsPage.mock.calls).toEqual([
      [1, 200],
      [2, 200],
    ]);
    expect(result.users).toHaveLength(203);
    expect(result.usersComplete).toBe(true);
    expect(s.calls).toEqual([
      'friends:1:200',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'friends:2:200',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'groups',
    ]);
  });

  it('asks once with the SDK default size and never trusts an answer of exactly 400', async () => {
    for (const [count, complete] of [
      [1_200, true],
      [400, false],
    ] as const) {
      const s = setup([friends(count)]);
      const result = await collectContacts(s.source, { sleep: s.sleep });
      expect(s.source.friendsPage.mock.calls).toEqual([[1, 20_000]]);
      expect(result.users).toHaveLength(count);
      expect(result.usersComplete).toBe(complete);
    }
  });

  it('requests an empty second page after exactly 200 friends', async () => {
    const s = setup([friends(200), []]);
    const result = await s.collect();
    expect(result.users).toHaveLength(200);
    expect(result.usersComplete).toBe(true);
    expect(s.source.friendsPage.mock.calls).toEqual([
      [1, 200],
      [2, 200],
    ]);
  });

  it('stops after 50 full pages and marks users incomplete', async () => {
    const s = setup();
    s.source.friendsPage.mockImplementation(async (page) => friends(200, (page - 1) * 200));
    const result = await s.collect();
    expect(FRIEND_MAX_PAGES).toBe(1);
    expect(FRIEND_PAGE_SIZE).toBe(20_000);
    expect(s.source.friendsPage).toHaveBeenCalledTimes(50);
    expect(s.source.friendsPage).toHaveBeenNthCalledWith(1, 1, 200);
    expect(s.source.friendsPage).toHaveBeenLastCalledWith(50, 200);
    expect(result.users).toHaveLength(10_000);
    expect(result.usersComplete).toBe(false);
  });

  it('keeps the first duplicate across pages without changing the paging decision', async () => {
    const s = setup([friends(200), [{ userId: 'u-0', displayName: 'Changed' }]]);
    const result = await s.collect();
    expect(result.users).toHaveLength(200);
    expect(result.users[0]?.displayName).toBe('User 0');
    expect(result.usersComplete).toBe(true);
  });

  it('keeps page one when page two fails and still collects groups', async () => {
    const s = setup();
    s.source.friendsPage
      .mockResolvedValueOnce(friends(200))
      .mockRejectedValueOnce(new ZcaPortError('contacts_failed'));
    s.source.groupIds.mockResolvedValue(groupList(['g1']));
    const result = await s.collect();
    expect(result.users).toHaveLength(200);
    expect(result.usersComplete).toBe(false);
    expect(result.groupsComplete).toBe(true);
    expect(s.source.groupIds).toHaveBeenCalledOnce();
  });

  it('uses raw page lengths and accumulates bad ids', async () => {
    const first = friends(199);
    const s = setup([
      [...first, { userId: 'bad/id' }],
      [{ userId: 'u-last', phoneNumber: '84912345678' }, { userId: 'another/bad' }],
    ]);
    const result = await s.collect();
    expect(result.users).toHaveLength(200);
    expect(result.usersComplete).toBe(false);
    expect(result.dropped).toBe(2);
    expect(s.source.friendsPage).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: 'all invalid',
      page: [null, { userId: 'bad/id' }, { id: 'changed-sdk-format' }],
      valid: 0,
    },
    { label: 'partial invalid id', page: [...friends(1), { userId: 'bad/id' }], valid: 1 },
    { label: 'partial non-object', page: [...friends(1), null], valid: 1 },
  ])('keeps a $label page incomplete', async ({ page, valid }) => {
    const result = await setup([page]).collect();
    expect(result.users).toHaveLength(valid);
    expect(result.usersComplete).toBe(false);
  });

  it('remembers an invalid entry from a full page when the final page is valid', async () => {
    const result = await setup([[...friends(199), null], friends(1, 200)]).collect();
    expect(result.users).toHaveLength(200);
    expect(result.usersComplete).toBe(false);
  });

  it.each([
    { label: 'zero valid groups', info: { gridInfoMap: {} } },
    { label: 'invalid group id', info: groupInfo(['bad/id']) },
    { label: 'non-object group', info: { gridInfoMap: { g1: null } } },
    {
      label: 'partially invalid batch',
      info: { gridInfoMap: { ...groupInfo(['g1']).gridInfoMap, g2: null } },
    },
  ])('keeps a non-empty group id list incomplete after $label', async ({ info }) => {
    const s = setup();
    s.source.groupIds.mockResolvedValue(groupList(['g1', 'g2']));
    s.source.groupInfo.mockResolvedValue(info);
    expect((await s.collect()).groupsComplete).toBe(false);
  });

  it('keeps a filtered group id list incomplete while retaining valid groups', async () => {
    const s = setup();
    s.source.groupIds.mockResolvedValue(groupList(['bad/id', 'g1']));
    const result = await s.collect();
    expect(result.groups).toHaveLength(1);
    expect(result.groupsComplete).toBe(false);
  });

  it('does not call a malformed friend page complete', async () => {
    const s = setup();
    s.source.friendsPage.mockResolvedValueOnce({ users: [] });
    expect((await s.collect()).usersComplete).toBe(false);
  });

  it('keeps an empty first friends page incomplete while retaining a complete group listing', async () => {
    const s = setup([[]]);
    s.source.groupIds.mockResolvedValue(groupList(['g1']));
    expect(await s.collect()).toMatchObject({
      users: [],
      usersComplete: false,
      groupsComplete: true,
    });
  });

  it('counts discarded NUL-bearing names without losing contacts or safe fallback names', async () => {
    const s = setup([
      [{ userId: 'u1', displayName: 'Bad\u0000name', zaloName: 'Safe fallback', isFr: 1 }],
    ]);
    s.source.groupIds.mockResolvedValue(groupList(['g1']));
    s.source.groupInfo.mockResolvedValue({
      gridInfoMap: { g1: { groupId: 'g1', name: 'Bad\u0000group', totalMember: 2_147_483_648 } },
    });
    const result = await s.collect();
    expect(result).toMatchObject({
      users: [{ externalId: 'u1', displayName: 'Safe fallback' }],
      groups: [{ externalId: 'g1', displayName: null, memberCount: null }],
      usersComplete: true,
      groupsComplete: true,
      dropped: 2,
    });
    expect(JSON.stringify(result)).not.toContain('\\u0000');
  });

  it.each(['friendsPage', 'groupIds', 'groupInfo'] as const)(
    'stops and rethrows not_connected from %s',
    async (method) => {
      const s = setup();
      s.source.groupIds.mockResolvedValue(groupList(['g1']));
      const error = new ZcaPortError('not_connected');
      s.source[method].mockRejectedValueOnce(error);
      await expect(s.collect()).rejects.toBe(error);
      if (method === 'friendsPage') expect(s.source.groupIds).not.toHaveBeenCalled();
      if (method !== 'groupInfo') expect(s.source.groupInfo).not.toHaveBeenCalled();
    },
  );

  describe.each(['stopped', 'not_logged_in'] as const)('session error %s', (code) => {
    it('rejects during friend paging without further calls or sleeps', async () => {
      const s = setup();
      const error = new ZcaPortError(code);
      s.source.friendsPage.mockResolvedValueOnce(friends(200)).mockRejectedValueOnce(error);
      await expect(s.collect()).rejects.toBe(error);
      expect(s.source.friendsPage.mock.calls).toEqual([
        [1, 200],
        [2, 200],
      ]);
      expect(s.source.groupIds).not.toHaveBeenCalled();
      expect(s.source.groupInfo).not.toHaveBeenCalled();
      expect(s.sleep).toHaveBeenCalledTimes(1);
    });

    it('rejects while listing groups without further calls or sleeps', async () => {
      const s = setup();
      const error = new ZcaPortError(code);
      s.source.groupIds.mockRejectedValueOnce(error);
      await expect(s.collect()).rejects.toBe(error);
      expect(s.source.friendsPage).toHaveBeenCalledExactlyOnceWith(1, 200);
      expect(s.source.groupIds).toHaveBeenCalledOnce();
      expect(s.source.groupInfo).not.toHaveBeenCalled();
      expect(s.sleep).toHaveBeenCalledTimes(1);
    });

    it('rejects during group batching without further calls or sleeps', async () => {
      const s = setup();
      const error = new ZcaPortError(code);
      const ids = groupIds(120);
      s.source.groupIds.mockResolvedValueOnce(groupList(ids));
      s.source.groupInfo
        .mockImplementationOnce(async (batch) => groupInfo(batch))
        .mockRejectedValueOnce(error);
      await expect(s.collect()).rejects.toBe(error);
      expect(s.source.friendsPage).toHaveBeenCalledExactlyOnceWith(1, 200);
      expect(s.source.groupIds).toHaveBeenCalledOnce();
      expect(s.source.groupInfo.mock.calls).toEqual([[ids.slice(0, 50)], [ids.slice(50, 100)]]);
      expect(s.sleep).toHaveBeenCalledTimes(3);
    });
  });

  it.each(['friendsPage', 'groupIds', 'groupInfo'] as const)(
    'discards text from a non-port error in %s',
    async (method) => {
      const s = setup();
      s.source.groupIds.mockResolvedValue(groupList(['g1']));
      s.source[method].mockRejectedValueOnce(new Error('private-sdk-detail'));
      const result = await s.collect();
      expect(method === 'friendsPage' ? result.usersComplete : result.groupsComplete).toBe(false);
      expect(JSON.stringify(result)).not.toContain('private-sdk-detail');
    },
  );

  it('collects 120 groups in batches of 50, 50 and 20 with gaps', async () => {
    const s = setup();
    const ids = groupIds(120);
    s.source.groupIds.mockImplementation(async () => {
      s.calls.push('groups');
      return groupList(ids);
    });
    const result = await s.collect();
    expect(s.source.groupInfo.mock.calls).toEqual([
      [ids.slice(0, 50)],
      [ids.slice(50, 100)],
      [ids.slice(100)],
    ]);
    expect(result.groups).toHaveLength(120);
    expect(result.groupsComplete).toBe(true);
    expect(result.groups[0]).toEqual({
      kind: 'group',
      externalId: 'g-0',
      displayName: 'Group g-0',
      memberCount: 2,
      avatarUrl: null,
    });
    expect(s.calls).toEqual([
      'friends:1:200',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'groups',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'info:50',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'info:50',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'info:20',
    ]);
  });

  it.each(['throw', 'malformed'] as const)('retains earlier groups on a later %s', async (mode) => {
    const s = setup();
    s.source.groupIds.mockResolvedValue(groupList(groupIds(120)));
    s.source.groupInfo.mockImplementationOnce(async (ids) => groupInfo(ids));
    if (mode === 'throw') {
      s.source.groupInfo.mockRejectedValueOnce(new ZcaPortError('contacts_failed'));
    } else s.source.groupInfo.mockResolvedValueOnce({ gridInfoMap: null });
    const result = await s.collect();
    expect(result.groups).toHaveLength(50);
    expect(result.groupsComplete).toBe(false);
    expect(s.source.groupInfo).toHaveBeenCalledTimes(2);
  });

  it.each([0, 49])(
    'marks groups incomplete when the first batch returns only %i of 50 requested ids',
    async (returned) => {
      const s = setup();
      const ids = groupIds(51);
      s.source.groupIds.mockResolvedValue(groupList(ids));
      s.source.groupInfo.mockImplementationOnce(async (batch) => ({
        ...groupInfo(batch.slice(0, returned)),
        removedsGroup: [],
        unchangedsGroup: batch.slice(returned),
      }));
      const result = await s.collect();
      expect(result.groups.map((group) => group.externalId)).toEqual([
        ...ids.slice(0, returned),
        ids[50],
      ]);
      expect(result.groupsComplete).toBe(false);
      expect(s.source.groupInfo).toHaveBeenCalledTimes(2);
    },
  );

  it('caps group collection without claiming a truncated list is complete', async () => {
    const s = setup();
    s.source.groupIds.mockResolvedValue(groupList(groupIds(GROUP_MAX + 1)));
    const result = await s.collect();
    expect(result.groups).toHaveLength(GROUP_MAX);
    expect(result.groupsComplete).toBe(false);
    expect(s.source.groupInfo).toHaveBeenCalledTimes(GROUP_MAX / 50);
  });

  it('returns incomplete groups for malformed getAllGroups', async () => {
    const s = setup();
    s.source.groupIds.mockResolvedValueOnce({ version: '1' });
    const result = await s.collect();
    expect(result.groups).toEqual([]);
    expect(result.groupsComplete).toBe(false);
    expect(s.source.groupInfo).not.toHaveBeenCalled();
  });

  it('returns incomplete groups when getAllGroups throws', async () => {
    const s = setup();
    s.source.groupIds.mockRejectedValueOnce(new ZcaPortError('contacts_failed'));
    const result = await s.collect();
    expect(result.groups).toEqual([]);
    expect(result.groupsComplete).toBe(false);
    expect(s.source.groupInfo).not.toHaveBeenCalled();
  });

  it('awaits the injected gap before making the next SDK call', async () => {
    const s = setup();
    s.source.groupIds.mockResolvedValue(groupList(['g1']));
    const gap = Promise.withResolvers<void>();
    s.sleep.mockReturnValueOnce(gap.promise);
    const collecting = s.collect();
    await vi.waitFor(() => expect(s.sleep).toHaveBeenCalledOnce());
    expect(s.source.groupIds).not.toHaveBeenCalled();
    gap.resolve();
    expect((await collecting).groupsComplete).toBe(true);
  });

  it('keeps empty friends and group listings incomplete so stored contacts cannot all be marked gone', async () => {
    const s = setup();
    expect(await s.collect()).toEqual({
      users: [],
      groups: [],
      usersComplete: false,
      groupsComplete: false,
      dropped: 0,
    });
    expect(s.sleep).toHaveBeenCalledExactlyOnceWith(1000);
  });
});

describe('parseAliases (S29-01)', () => {
  it('keeps only a bounded userId and trimmed alias, dropping unusable entries', () => {
    const parsed = parseAliases({
      items: [
        { userId: 'u-1', alias: '  Chị Hà  ', phoneNumber: '84912345678' },
        { userId: 'u-2', alias: '   ' },
        { userId: 'bad/id', alias: 'X' },
        { userId: 'u-3', alias: null },
        { userId: 'u-4', alias: '😀'.repeat(200) },
        { userId: 'u-5', alias: '😀'.repeat(201) },
        { userId: 'u-1', alias: 'Duplicate' },
        null,
      ],
    });
    expect(parsed?.aliases).toEqual(
      new Map([
        ['u-1', 'Chị Hà'],
        ['u-4', '😀'.repeat(200)],
      ]),
    );
    expect(parsed?.count).toBe(8);
    expect(parsed?.invalid).toBe(3);
    expect(JSON.stringify([...(parsed?.aliases ?? [])])).not.toContain('84912345678');
  });

  it('abandons the page when the answer shape is not an items array', () => {
    for (const raw of [null, {}, { items: null }, { items: 'x' }, []])
      expect(parseAliases(raw)).toBeNull();
  });

  it('drops a hostile getter without exposing its text', () => {
    const parsed = parseAliases({
      items: [
        {
          userId: 'u-1',
          get alias(): string {
            throw new Error('84912345678');
          },
        },
        { userId: 'u-2', alias: 'OK' },
      ],
    });
    expect(parsed?.aliases).toEqual(new Map([['u-2', 'OK']]));
    expect(parsed?.invalid).toBe(1);
    expect(JSON.stringify([...(parsed?.aliases ?? [])])).not.toContain('84912345678');
  });
});

describe('collectContacts aliases (S29-01)', () => {
  it('attaches an alias for every friend when the alias list completes, null when absent', async () => {
    const s = setup(
      [friends(2)],
      [{ items: [{ userId: 'u-0', alias: 'Tên gợi nhớ' }], updateTime: '' }],
    );
    const result = await s.collect();
    expect(ALIAS_PAGE_SIZE).toBe(100);
    expect(s.source.aliasesPage).toHaveBeenCalledWith(1, ALIAS_PAGE_SIZE);
    expect(result.users.map((u) => [u.externalId, u.aliasName])).toEqual([
      ['u-0', 'Tên gợi nhớ'],
      ['u-1', null],
    ]);
    expect(result.usersComplete).toBe(true);
    expect(s.calls).toEqual([
      'friends:1:200',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'aliases:1:100',
      `sleep:${CONTACT_CALL_GAP_MS}`,
      'groups',
    ]);
  });

  it('keeps the alias of someone who is not a friend as a non-friend contact', async () => {
    const s = setup([friends(1)], [{ items: [{ userId: 'stranger', alias: 'Dino' }] }]);
    const result = await s.collect();
    expect(result.users.find((u) => u.externalId === 'stranger')).toEqual({
      kind: 'user',
      externalId: 'stranger',
      displayName: null,
      aliasName: 'Dino',
      globalId: null,
      isFriend: false,
      avatarUrl: null,
    });
    expect(result.usersComplete).toBe(true);
  });

  it('keeps a non-friend alias when the friend list is empty, without marking anyone gone', async () => {
    const s = setup([[]], [{ items: [{ userId: 'stranger', alias: 'Dino' }] }]);
    const result = await s.collect();
    expect(result.users).toMatchObject([{ externalId: 'stranger', aliasName: 'Dino' }]);
    expect(result.usersComplete).toBe(false);
  });

  it('keeps a partial alias page without clearing absent aliases when the list fails', async () => {
    const s = setup([friends(2)]);
    const fullPage = Array.from({ length: 100 }, (_, i) =>
      i === 0 ? { userId: 'u-1', alias: 'Một phần' } : { userId: `other-${i}`, alias: `A${i}` },
    );
    s.source.aliasesPage = vi
      .fn()
      .mockResolvedValueOnce({ items: fullPage })
      .mockRejectedValueOnce(new ZcaPortError('contacts_failed'));
    const result = await s.collect();
    expect(result.users.find((u) => u.externalId === 'u-1')?.aliasName).toBe('Một phần');
    expect(result.users.find((u) => u.externalId === 'u-0')).not.toHaveProperty('aliasName');
    expect(result).toMatchObject({ usersComplete: true, aliasesIncomplete: true });
  });

  it('never clears aliases when the alias answer is malformed or invalid', async () => {
    const s = setup([friends(1)], [{ items: [{ userId: 'bad/id', alias: 'X' }] }]);
    const result = await s.collect();
    expect(result.users[0]).not.toHaveProperty('aliasName');
    const s2 = setup([friends(1)]);
    s2.source.aliasesPage = vi.fn().mockResolvedValueOnce({ items: 'bad' });
    const second = await s2.collect();
    expect(second.users[0]).not.toHaveProperty('aliasName');
    expect(second).toMatchObject({ usersComplete: true, aliasesIncomplete: true });
  });
});

describe('parseFriends account status', () => {
  it.each([
    { label: 'normal', value: 0, expected: 0 },
    { label: 'disabled', value: 3, expected: 3 },
    { label: 'absent', value: undefined, expected: undefined },
    { label: 'string', value: '3', expected: undefined },
    { label: 'negative', value: -1, expected: undefined },
    { label: 'fraction', value: 1.5, expected: undefined },
    { label: 'too large', value: 40_000, expected: undefined },
  ])('keeps accountStatus only when it is a small integer: $label', ({ value, expected }) => {
    const [user] = parseFriends([{ userId: 'u-1', accountStatus: value }]).users;
    expect(user?.accountStatus).toBe(expected);
  });
});
