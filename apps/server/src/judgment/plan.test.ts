import type { TriggerKind } from '@eku-pi/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageRow } from '../db/messages.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import {
  type AddresseeCandidate,
  addresseeCandidates,
  type PlanMessage,
  planOnMessage,
  type ViewMessage,
} from './plan.js';

const T0 = Date.parse('2026-12-19T12:00:00Z');
const MIN = 60_000;

let fx: JudgmentFixture;

beforeEach(() => {
  fx = JudgmentFixture.create();
});

afterEach(() => {
  fx.close();
});

function planMessage(
  row: MessageRow,
  o: { signal?: TriggerKind | null; inConversation?: boolean; candidates?: AddresseeCandidate[] },
): PlanMessage {
  return {
    row,
    signal: o.signal ?? null,
    senderUid: 'u1',
    senderMultiplier: 1,
    inConversation: o.inConversation ?? false,
    candidates: o.candidates ?? [],
  };
}

function plan(
  messages: PlanMessage[],
  o: { allowChime?: boolean; atOnly?: boolean; recovered?: boolean; chimeSeq?: number } = {},
) {
  return planOnMessage({
    messages,
    personaName: '艾可',
    chimeSeq: o.chimeSeq ?? null,
    allowChime: o.allowChime ?? true,
    atOnly: o.atOnly ?? false,
    recovered: o.recovered ?? false,
  });
}

describe('planOnMessage', () => {
  let sender: string;
  let other: string;
  let row: MessageRow;
  let candidate: AddresseeCandidate;

  beforeEach(() => {
    sender = fx.member({ nickname: '甲' });
    other = fx.member({ nickname: '乙' });
    row = fx.say(sender, { at: T0, text: '在吗' });
    candidate = { userId: other, uid: 'u2', name: '乙' };
  });

  const ids = (p: ReturnType<typeof plan>) => p.questions.map((q) => q.id);

  it.each(['at', 'reply'] as const)(
    'skips to.self, follow and chime for an explicit %s',
    (signal) => {
      for (const inConversation of [true, false]) {
        const p = plan([planMessage(row, { signal, inConversation, candidates: [candidate] })]);
        expect(ids(p)).toEqual([`to.u2.m${row.seq}`, `done.m${row.seq}`]);
        expect(p.perMessage.get(row.id)).toEqual({
          wake: null,
          follow: null,
          chime: null,
          done: `done.m${row.seq}`,
          addressees: [{ id: `to.u2.m${row.seq}`, userId: other }],
        });
      }
    },
  );

  it('asks an at-only group only done and the addressees', () => {
    for (const inConversation of [true, false]) {
      const p = plan([planMessage(row, { inConversation, candidates: [candidate] })], {
        atOnly: true,
      });
      expect(ids(p)).toEqual([`to.u2.m${row.seq}`, `done.m${row.seq}`]);
      expect(p.atOnly).toBe(true);
    }
  });

  it('asks follow in conversation, a name included', () => {
    for (const signal of [null, 'alias'] as const) {
      const p = plan([planMessage(row, { signal, inConversation: true, candidates: [candidate] })]);
      expect(ids(p)).toEqual([
        `to.self.m${row.seq}`,
        `to.u2.m${row.seq}`,
        `done.m${row.seq}`,
        `follow.m${row.seq}`,
      ]);
    }
  });

  it('asks chime out of conversation only when allowed and not recovered', () => {
    const base = [`to.self.m${row.seq}`, `done.m${row.seq}`];
    expect(ids(plan([planMessage(row, {})]))).toEqual([...base, `chime.m${row.seq}`]);
    expect(ids(plan([planMessage(row, {})], { allowChime: false }))).toEqual(base);
    expect(ids(plan([planMessage(row, {})], { recovered: true }))).toEqual(base);
    expect(plan([planMessage(row, {})]).questions.at(-1)?.question.type).toBe('score');
  });

  it('asks still once per request, last', () => {
    const second = fx.say(other, { at: T0 + MIN, text: '在' });
    const p = plan([planMessage(row, {}), planMessage(second, {})], {
      chimeSeq: 3,
      allowChime: false,
    });
    expect(ids(p)).toEqual([
      `to.self.m${row.seq}`,
      `done.m${row.seq}`,
      `to.self.m${second.seq}`,
      `done.m${second.seq}`,
      'still.m3',
    ]);
    expect(p.still).toBe('still.m3');
    expect(p.questions.at(-1)?.question).toMatchObject({ type: 'score' });
  });

  it('refuses DMs, her own rows and rows out of order', () => {
    expect(() => plan([planMessage(row, { signal: 'dm' })])).toThrow('cannot be judged');
    const hers = fx.say('self', { at: T0 + MIN, text: '在' });
    expect(() => plan([planMessage(hers, {})])).toThrow('is not inbound');
    const later = fx.say(sender, { at: T0 + 2 * MIN, text: '？' });
    expect(() => plan([planMessage(later, {}), planMessage(row, {})])).toThrow('ascending');
    expect(() => plan([])).toThrow('at least one message');
  });
});

describe('addresseeCandidates', () => {
  function view(rows: MessageRow[]): ViewMessage[] {
    const rendered = new MessageViewBuilder(fx.handle, DEFAULT_VIEW_OPTIONS).build(
      { view: fx.view, selfDisplayName: '艾可' },
      rows,
    );
    return rows.map((row, i) => ({ row, message: rendered[i] as ViewMessage['message'] }));
  }

  const asCandidate = (v: ViewMessage): AddresseeCandidate => ({
    userId: v.row.userId as string,
    uid: v.message.uid,
    name: v.message.displayName,
  });

  it('takes the last four speakers before the message, newest first', () => {
    const names = ['甲', '乙', '丙', '丁', '戊', '己', '庚'];
    const users = names.map((nickname) => fx.member({ nickname }));
    const sender = users[6] as string;
    const rows: MessageRow[] = [];
    let at = T0;
    const say = (u: string | 'self', text: string) => {
      at += MIN;
      rows.push(fx.say(u, { at, text }));
    };
    say(users[0] as string, '1');
    say(users[1] as string, '2');
    say(sender, '自己');
    say(users[2] as string, '3');
    say('self', '我');
    say(users[3] as string, '4');
    say(users[4] as string, '5');
    say(users[3] as string, '4 again');
    say(users[5] as string, '6');
    say(sender, '目标');
    const vs = view(rows);
    const target = vs.at(-1) as ViewMessage;
    const all = new Set(vs.map((v) => v.message.uid));
    const got = addresseeCandidates(vs, target, null, [], all, 4);
    expect(got.map((c) => c.name)).toEqual(['己', '丁', '戊', '丙']);
    expect(got[0]).toEqual({ userId: users[5], uid: 'u6', name: '己' });
  });

  it('adds the quoted author and the mentioned users after the speakers', () => {
    const a = fx.member({ nickname: '甲' });
    const b = fx.member({ nickname: '乙' });
    const c = fx.member({ nickname: '丙' });
    const d = fx.member({ nickname: '丁' });
    const sender = fx.member({ nickname: '戊' });
    const rows = [
      fx.say(c, { at: T0, text: '被引用' }),
      fx.say(d, { at: T0 + MIN, text: '提到' }),
      fx.say(a, { at: T0 + 2 * MIN, text: '1' }),
      fx.say(sender, { at: T0 + 3 * MIN, text: '目标' }),
    ];
    const vs = view(rows);
    const [quoted, mentioned, speaker, target] = vs as [
      ViewMessage,
      ViewMessage,
      ViewMessage,
      ViewMessage,
    ];
    const uids = new Set(vs.map((v) => v.message.uid));
    const got = addresseeCandidates(
      [speaker, target],
      target,
      asCandidate(quoted),
      [asCandidate(mentioned), asCandidate(speaker), asCandidate(target)],
      uids,
      4,
    );
    expect(got.map((x) => x.name)).toEqual(['甲', '丙', '丁']);
    expect(got.some((x) => x.userId === b)).toBe(false);
  });

  it('drops candidates whose uid the input does not show', () => {
    const a = fx.member({ nickname: '甲' });
    const b = fx.member({ nickname: '乙' });
    const sender = fx.member({ nickname: '丙' });
    const rows = [
      fx.say(a, { at: T0, text: '1' }),
      fx.say(b, { at: T0 + MIN, text: '2' }),
      fx.say(sender, { at: T0 + 2 * MIN, text: '目标' }),
    ];
    const vs = view(rows);
    const visible = new Set(vs.slice(1).map((v) => v.message.uid));
    const got = addresseeCandidates(vs, vs[2] as ViewMessage, null, [], visible, 4);
    expect(got.map((x) => x.name)).toEqual(['乙']);
  });

  it('stops at the limit and takes none with 0', () => {
    const users = ['甲', '乙', '丙'].map((nickname) => fx.member({ nickname }));
    const sender = fx.member({ nickname: '丁' });
    const rows = [
      ...users.map((u, i) => fx.say(u, { at: T0 + i * MIN, text: `${i}` })),
      fx.say(sender, { at: T0 + 5 * MIN, text: '目标' }),
    ];
    const vs = view(rows);
    const uids = new Set(vs.map((v) => v.message.uid));
    const target = vs.at(-1) as ViewMessage;
    expect(addresseeCandidates(vs, target, null, [], uids, 2).map((x) => x.name)).toEqual([
      '丙',
      '乙',
    ]);
    expect(addresseeCandidates(vs, target, null, [], uids, 0)).toEqual([]);
  });
});
