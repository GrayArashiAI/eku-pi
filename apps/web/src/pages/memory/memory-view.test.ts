import {
  MEMORY_CATEGORY_TOKENS,
  type MemoryBookDto,
  type MemoryEntryDto,
  type MemoryLogDetail,
  type MemoryLogDto,
} from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import {
  ABOUT_ALL,
  bookProblems,
  CATEGORY_TEXT,
  contentDraftError,
  defaultBook,
  draftOf,
  draftProblem,
  entryPatch,
  hasLogDetail,
  latestRunAt,
  logSummary,
  logTitle,
  nextRunHint,
  personLabel,
  type RunHint,
  resolveAboutFilter,
  shortText,
} from './memory-view.js';

const PEOPLE = [
  { userId: 'usr_1', uid: 'u1', name: '小明' },
  { userId: 'usr_2', uid: 'u2', name: '阿光' },
  { userId: 'usr_3', uid: 'u3', name: '阿光' },
];

function entry(patch: Partial<MemoryEntryDto> = {}): MemoryEntryDto {
  return {
    id: 'mem_1',
    category: 'personal',
    content: '小明在准备考研',
    about: {
      group: false,
      users: [{ userId: 'usr_1', uid: 'u1', name: '小明', nameAtWrite: null }],
    },
    origin: 'extracted',
    isKept: false,
    status: 'active',
    endReason: null,
    clarity: 0.73,
    forgetAt: 1_800_000_000_000,
    halfLifeDays: 90,
    lastReviewedAt: 1_700_000_000_000,
    sourceLastMsgAt: 1_700_000_000_000,
    reviewCount: 0,
    sourceCount: 1,
    endedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...patch,
  };
}

function log(detail: MemoryLogDetail): MemoryLogDto {
  return {
    id: 'log_1',
    status: 'ok',
    createdAt: 1_700_000_000_000,
    turnId: null,
    modelUsed: null,
    durationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    error: null,
    detail,
    entries: [],
    accountName: null,
  };
}

describe('memory labels', () => {
  it('has a name for every category the models can pick', () => {
    expect(Object.keys(CATEGORY_TEXT).sort()).toEqual(Object.keys(MEMORY_CATEGORY_TOKENS).sort());
    expect(CATEGORY_TEXT.bot_directive).toBe('关于自己');
    expect(CATEGORY_TEXT.ephemeral_event).toBe('临时');
  });
});

describe('resolveAboutFilter', () => {
  it('reads 全部人, the whole chat, a uid and a unique name', () => {
    expect(resolveAboutFilter('', PEOPLE, '整个群')).toEqual({ kind: 'all' });
    expect(resolveAboutFilter(ABOUT_ALL, PEOPLE, '整个群')).toEqual({ kind: 'all' });
    expect(resolveAboutFilter('整个群', PEOPLE, '整个群')).toEqual({ kind: 'group' });
    expect(resolveAboutFilter('这段私聊', PEOPLE, '这段私聊')).toEqual({ kind: 'group' });
    expect(resolveAboutFilter('u2', PEOPLE, '整个群')).toEqual({ kind: 'user', userId: 'usr_2' });
    expect(resolveAboutFilter('小明', PEOPLE, '整个群')).toEqual({
      kind: 'user',
      userId: 'usr_1',
    });
  });

  it('reads the label the list shows for a member, which names even a shared name', () => {
    const [, aguang] = PEOPLE;
    if (!aguang) throw new Error('No member');
    expect(personLabel(aguang)).toBe('阿光(u2)');
    expect(resolveAboutFilter('阿光(u2)', PEOPLE, '整个群')).toEqual({
      kind: 'user',
      userId: 'usr_2',
    });
    expect(resolveAboutFilter('阿光(u3)', PEOPLE, '整个群')).toEqual({
      kind: 'user',
      userId: 'usr_3',
    });
    // A label whose name and uid belong to different members names nobody.
    expect(resolveAboutFilter('小明(u2)', PEOPLE, '整个群')).toBeNull();
  });

  it('names nobody for a shared name, an unknown text or a text with extra spaces', () => {
    expect(resolveAboutFilter('阿光', PEOPLE, '整个群')).toBeNull();
    expect(resolveAboutFilter('u9', PEOPLE, '整个群')).toBeNull();
    expect(resolveAboutFilter(' u1', PEOPLE, '整个群')).toBeNull();
    expect(resolveAboutFilter('整个群', PEOPLE, '这段私聊')).toBeNull();
  });
});

describe('contentDraftError', () => {
  it('refuses what the server would change or refuse', () => {
    expect(contentDraftError('小明在准备考研', 200)).toBeNull();
    expect(contentDraftError('小明 在准备考研', 200)).toBeNull();
    expect(contentDraftError('第一行\n第二行', 200)).toBe('只能写一行');
    expect(contentDraftError(' 小明', 200)).toBe('首尾不能有空白');
    expect(contentDraftError('小明　', 200)).toBe('首尾不能有空白');
    expect(contentDraftError('小明  考研', 200)).toBe('中间只能用单个半角空格隔开');
    expect(contentDraftError('小明\t考研', 200)).toBe('中间只能用单个半角空格隔开');
    expect(contentDraftError('小明　考研', 200)).toBe('中间只能用单个半角空格隔开');
    expect(contentDraftError('一二三', 2)).toBe('最多 2 字');
  });

  it('asks for content and for someone the entry is about', () => {
    const draft = draftOf(entry());
    expect(draftProblem(draft, 200, '整个群')).toBeNull();
    expect(draftProblem({ ...draft, content: '' }, 200, '整个群')).toBe('写下要记住的内容');
    expect(draftProblem({ ...draft, userIds: [] }, 200, '整个群')).toBe(
      '至少选一个人，或者打开「整个群」',
    );
    expect(draftProblem({ ...draft, userIds: [], aboutGroup: true }, 200, '整个群')).toBeNull();
    const many = Array.from({ length: 21 }, (_, i) => `usr_${i}`);
    expect(draftProblem({ ...draft, userIds: many }, 200, '整个群')).toBe('最多选 20 个人');
  });
});

describe('entryPatch', () => {
  it('sends only what changed', () => {
    const e = entry();
    expect(entryPatch(e, draftOf(e))).toEqual({});
    expect(entryPatch(e, { ...draftOf(e), content: '小明考上了' })).toEqual({
      content: '小明考上了',
    });
    expect(entryPatch(e, { ...draftOf(e), category: 'news' })).toEqual({ category: 'news' });
    expect(entryPatch(e, { ...draftOf(e), aboutGroup: true })).toEqual({ about: { group: true } });
    expect(entryPatch(e, { ...draftOf(e), userIds: ['usr_1', 'usr_2'] })).toEqual({
      about: { userIds: ['usr_1', 'usr_2'] },
    });
  });

  it('treats the same people in another order as unchanged', () => {
    const e = entry({
      about: {
        group: false,
        users: [
          { userId: 'usr_1', uid: 'u1', name: '小明', nameAtWrite: null },
          { userId: 'usr_2', uid: 'u2', name: '阿光', nameAtWrite: '老光' },
        ],
      },
    });
    expect(entryPatch(e, { ...draftOf(e), userIds: ['usr_2', 'usr_1'] })).toEqual({});
  });

  it('sends the people when a whole-chat entry is narrowed to them', () => {
    const e = entry({ about: { group: true, users: [] } });
    expect(entryPatch(e, { ...draftOf(e), aboutGroup: false, userIds: ['usr_3'] })).toEqual({
      about: { userIds: ['usr_3'] },
    });
  });
});

function book(patch: Partial<MemoryBookDto> = {}): MemoryBookDto {
  return {
    groupId: 'grp_1',
    groupName: '猫猫茶话会',
    personaId: 'per_1',
    personaName: '艾可',
    chatType: 'group',
    memoryEnabled: true,
    hasEntity: true,
    account: { id: 'acc_1', name: '艾可' },
    extractConfigured: true,
    recallConfigured: true,
    spans: [],
    activeCount: 0,
    keptCount: 0,
    cap: 300,
    running: false,
    ...patch,
  };
}

function spanRunAt(id: string, lastRunAt: number | null): MemoryBookDto['spans'][number] {
  return {
    id,
    accountId: 'acc_1',
    accountName: '艾可',
    open: true,
    hasEntity: true,
    startAfterSeq: 0,
    extractedToSeq: 0,
    releaseToSeq: 0,
    pendingRows: 0,
    lastRunAt,
    nextAttemptAt: null,
    lastError: null,
  };
}

describe('nextRunHint', () => {
  const hint: RunHint = { until: 30_000, seenRunning: false, lastRunAt: 500 };
  const idle = book({ spans: [spanRunAt('spn_1', 500), spanRunAt('spn_2', null)] });

  it('stays while the poll window is open and no run has been seen', () => {
    expect(nextRunHint(hint, idle, 29_999)).toBe(hint);
  });

  it('closes once the run is seen running and then seen finished', () => {
    const seen = nextRunHint(hint, { ...idle, running: true }, 1_000);
    expect(seen).toEqual({ until: 30_000, seenRunning: true, lastRunAt: 500 });
    expect(nextRunHint(seen, { ...idle, running: true }, 45_000)).toBe(seen);
    expect(nextRunHint(seen, idle, 4_000)).toBeNull();
  });

  it('closes when a newer run time shows a run that ended between two polls', () => {
    const ran = book({ spans: [spanRunAt('spn_1', 500), spanRunAt('spn_2', 2_000)] });
    expect(nextRunHint(hint, ran, 3_000)).toBeNull();
    const first = { ...hint, lastRunAt: null };
    expect(nextRunHint(first, book({ spans: [spanRunAt('spn_1', null)] }), 3_000)).toBe(first);
    expect(nextRunHint(first, book({ spans: [spanRunAt('spn_1', 2_000)] }), 3_000)).toBeNull();
  });

  it('closes when the poll window ends with no run seen', () => {
    expect(nextRunHint(hint, idle, 30_000)).toBeNull();
  });

  it('stays closed', () => {
    expect(nextRunHint(null, { ...idle, running: true }, 0)).toBeNull();
  });
});

describe('books', () => {
  it('takes the newest run time of any span', () => {
    expect(latestRunAt(book())).toBeNull();
    expect(
      latestRunAt(
        book({ spans: [spanRunAt('a', 300), spanRunAt('b', null), spanRunAt('c', 900)] }),
      ),
    ).toBe(900);
  });

  it('opens on the fullest book whose persona keeps memory', () => {
    const off = book({ personaId: 'per_2', memoryEnabled: false, activeCount: 90 });
    const empty = book({ groupName: '测试群' });
    const some = book({ groupName: '猫猫茶话会', activeCount: 12 });
    const most = book({ groupName: '周末爬山', activeCount: 40 });
    expect(defaultBook([off, empty, some, most])).toBe(most);
    expect(defaultBook([off, empty])).toBe(empty);
    expect(defaultBook([off])).toBe(off);
    expect(defaultBook([])).toBeUndefined();
  });
});

describe('log rows', () => {
  it('names an extraction by its rows and counts what it did', () => {
    const row = log({
      action: 'extract',
      spanId: 'spn_1',
      fromSeq: 12,
      toSeq: 111,
      beforeRows: 0,
      afterRows: 50,
      gate: 0.8,
      answer: '…',
      applied: [
        { op: 'add', memoryId: 'm1', content: 'a', ownerWordReplaced: false },
        { op: 'add', memoryId: 'm2', content: 'b', ownerWordReplaced: false },
        { op: 'delete', memoryId: 'm3', content: 'c' },
      ],
      rejected: [{ line: 'x', reason: 'field_count' }],
      attempts: [],
    });
    expect(logTitle(row)).toBe('整理 m12–m111');
    expect(logSummary(row)).toBe('新增 2 · 删除 1 · 未采用 1');
  });

  it('names a release by its reason and an owner change as 管理员修改', () => {
    const position = log({
      action: 'position',
      spanId: 'spn_1',
      accountId: 'acc_1',
      reason: 'persona_change',
      leftToSeq: 40,
      releaseToSeq: 40,
    });
    expect(logTitle(position)).toBe('切换角色');
    expect(logSummary(position)).toBe('可整理到 m40');
    const pin = log({ action: 'owner_pin', memoryId: 'm1', before: null, after: null });
    expect(logTitle(pin)).toBe('管理员修改');
    expect(logSummary(pin)).toBe('置顶');
  });

  it('expands only rows with something to show', () => {
    const pin = log({ action: 'owner_pin', memoryId: 'm1', before: null, after: null });
    expect(hasLogDetail(pin)).toBe(false);
    expect(hasLogDetail({ ...pin, error: '记忆已被删除' })).toBe(true);
    expect(
      hasLogDetail(log({ action: 'owner_edit', memoryId: 'm1', before: '旧的', after: '新的' })),
    ).toBe(true);
    expect(
      hasLogDetail(log({ action: 'owner_delete', memoryId: 'm1', before: '旧的', after: null })),
    ).toBe(true);
    expect(
      hasLogDetail(log({ action: 'remember', memoryId: 'm1', sourceMessageId: 'msg_1' })),
    ).toBe(true);
  });

  it('shows the gate value against its threshold', () => {
    const gate = log({
      action: 'gate',
      spanId: 'spn_1',
      fromSeq: 5,
      toSeq: 5,
      probability: 0.123,
      threshold: 0.4,
      passed: false,
    });
    expect(logTitle(gate)).toBe('值得记的门槛');
    expect(logSummary(gate)).toBe('m5 · 0.12（门槛 0.40）没过');
  });
});

describe('bookProblems', () => {
  it('names the switch alone when memory is off', () => {
    expect(
      bookProblems(
        book({
          memoryEnabled: false,
          hasEntity: false,
          extractConfigured: false,
          recallConfigured: false,
        }),
      ),
    ).toEqual(['memory_off']);
  });

  it('names the missing chat instead of the models when no chat is connected', () => {
    expect(
      bookProblems(book({ hasEntity: false, extractConfigured: false, recallConfigured: false })),
    ).toEqual(['no_entity']);
  });

  it('names each missing model of a connected chat', () => {
    expect(bookProblems(book())).toEqual([]);
    expect(bookProblems(book({ extractConfigured: false }))).toEqual(['no_extract_model']);
    expect(bookProblems(book({ extractConfigured: false, recallConfigured: false }))).toEqual([
      'no_extract_model',
      'no_recall_model',
    ]);
  });
});

describe('shortText', () => {
  it('cuts by the characters the reader sees and marks the cut', () => {
    expect(shortText('小明在准备考研', 7)).toBe('小明在准备考研');
    expect(shortText('小明在准备考研', 4)).toBe('小明在准…');
    expect(shortText('😀😀😀', 2)).toBe('😀😀…');
  });
});
