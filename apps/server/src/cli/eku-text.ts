import type { ChatLog, LoggedMessage } from '../ops/chat-log.js';
import type { OpsChat } from '../ops/chats.js';
import type { Draft, OwnerResult } from '../ops/owner-result.js';
import type { OpsStatus } from '../ops/status.js';
import type { TurnSummary } from '../ops/turns.js';
import { oneLine } from '../util/text.js';

/** The pages use the same words. */
const TRIGGERS: Record<string, string> = {
  addressed: '唤醒',
  follow: '继续对话',
  chime: '插话',
  wakeup: '定时唤醒',
  owner: '后台消息',
};

/** The words of the page. */
const ACCOUNT_STATES: Record<string, string> = {
  connected: '在线',
  connecting: '连接中',
  error: '异常',
  stopped: '已停止',
};

const SEVERITIES: Record<string, string> = { info: '提示', warn: '警告', error: '错误' };

export function statusText(s: OpsStatus): string {
  const chatNames = new Map(s.chats.map((chat) => [chat.id, chat.name]));
  const notices = (sinceStart: boolean) =>
    s.notifications.filter((n) => n.sinceStart === sinceStart).map(noticeText);
  const older = notices(false);
  return blocks([
    [
      `Eku π ${s.version}，${shown(s.startedAt)} 启动，现在是 ${shown(s.now)}（${s.timeZone}）`,
      ...(s.newVersion === null ? [] : [`可以更新到 ${s.newVersion}`]),
    ],
    section(
      '机器人账号',
      s.accounts.map(
        ({ name, status, error }) =>
          `${name}：${ACCOUNT_STATES[status] ?? status}${error === null ? '' : `，${error}`}`,
      ),
    ),
    [
      `沙盒：${sandboxText(s.sandbox)}`,
      ...(s.sandbox.outdated ? ['沙盒的版本和程序不一样，可能是上次更新时没有下载成功'] : []),
    ],
    section('对话', s.chats.map(chatText)),
    section('这次启动以后的通知', notices(true)),
    older.length === 0 ? [] : section('更早的未读通知', older),
    s.moreNotifications ? ['再早的通知没有列出，用 eku api GET alerts 看'] : [],
    section(
      '最近的回复',
      s.recentTurns.map((turn) => {
        const chat = chatNames.get(turn.entityId ?? '') ?? '已经移除的对话';
        return `${shown(turn.at)} ${chat}：${turnText(turn)}`;
      }),
    ),
  ]);
}

function sandboxText({ files, commands, error }: OpsStatus['sandbox']): string {
  if (commands) return '正常';
  const reason = error ?? '没有说明原因';
  return files
    ? `角色不能运行命令，工作区的文件不受影响。${reason}`
    : `连不上，角色用不了工作区，聊天不受影响。${reason}`;
}

function noticeText(n: OpsStatus['notifications'][number]): string {
  const times = n.count > 1 ? `，从 ${shown(n.firstAt)} 起共 ${n.count} 次` : '';
  const detail = n.detail === '{}' ? '' : ` ${n.detail}`;
  return `${shown(n.at)} [${SEVERITIES[n.severity] ?? n.severity}] ${oneLine(n.title)}${times}${detail}`;
}

function chatText(chat: OpsChat): string {
  const facts = [
    chat.type === 'dm' ? '私聊' : '群聊',
    ...(chat.enabled ? [] : ['已停用']),
    `账号 ${chat.account}`,
    `角色 ${chat.character}`,
    `模型组合 ${chat.modelGroup}`,
    ...(chat.atOnly ? ['QQ 只推送 @ 机器人的消息'] : []),
    ...(chat.type === 'group' && !chat.judged
      ? ['没有能用的判断模型，只回 @、引用和叫名字的消息']
      : []),
  ];
  const draft = chat.draft ? `\n${indented(draftText(chat.draft), 4)}` : '';
  return `${chat.id} ${chat.name}：${facts.join('，')}${draft}`;
}

/** Why a turn ran and what became of it. */
function turnText(turn: TurnSummary): string {
  return `${TRIGGERS[turn.trigger] ?? turn.trigger}，${outcomeText(turn)}（${turn.id}）`;
}

function outcomeText(turn: TurnSummary): string {
  const reason = turn.error === null ? '' : `：${oneLine(turn.error)}`;
  switch (turn.outcome) {
    case 'error':
      return `出错了${reason}`;
    case 'timeout':
      return `超时了${reason}`;
    case 'aborted':
      return `中断了${reason}`;
    case 'unsent':
      return '写了回答，但没有发出去。多半是主对话模型不太会使用工具';
  }
  if (turn.sent > 0) return `发了 ${turn.sent} 条消息`;
  if (turn.refusal !== null) return `什么都没发，最后一次发送的结果是：${turn.refusal}`;
  return turn.trigger === 'owner' ? '没有往聊天里发消息' : '角色看了以后没有说话';
}

export function messagesText(
  chat: Pick<OpsChat, 'name' | 'atOnly'>,
  { messages, turns, more }: ChatLog,
): string {
  const turnById = new Map(turns.map((turn) => [turn.id, turn]));
  /** The last own message of each run. */
  const lastSent = new Map(
    messages.flatMap((m) => (m.self && m.turnId !== null ? [[m.turnId, m.id] as const] : [])),
  );
  const answered = new Set(messages.flatMap((m) => (m.self ? [] : [m.turnId])));
  /** The runs that no message leads to. */
  const alone = turns.filter((turn) => !answered.has(turn.id) && !lastSent.has(turn.id));

  const lines: string[] = [];
  let day = '';
  const at = (time: string) => {
    const [date = '', clock = ''] = time.split('T');
    if (date !== day) lines.push(...(day === '' ? [] : ['']), date);
    day = date;
    return clock;
  };
  const pushAlone = (before: string | null) => {
    while (alone[0] && (before === null || alone[0].at < before)) {
      const turn = alone.shift();
      if (turn) lines.push(`${at(turn.at)} → ${turnText(turn)}`);
    }
  };
  for (const m of messages) {
    pushAlone(m.at);
    const quote = m.quote === null ? '' : `（引用 ${oneLine(m.quote)}）`;
    const said = `${m.from}${quote}：${m.text}${m.recalled ? '（已撤回）' : ''}`;
    // On one line, so that only a note of this program can begin with an arrow.
    lines.push(`${at(m.at)} ${m.id} ${m.uid} ${oneLine(said)}`);
    const note = noteOf(m, turnById, lastSent, answered);
    if (note !== '') lines.push(`      → ${note}`);
  }
  pushAlone(null);

  return blocks([[headOf(chat, messages), ...(more ? [olderHint(messages)] : [])], lines]);
}

function headOf(chat: Pick<OpsChat, 'name' | 'atOnly'>, messages: readonly LoggedMessage[]) {
  if (messages.length > 0) return `${chat.name}，${messages.length} 条消息`;
  const why = chat.atOnly ? 'QQ 只推送这个群里 @ 机器人的消息。' : '';
  return `${chat.name} 在这段时间没有消息，也就是机器人没有收到。${why}`;
}

function olderHint(messages: readonly LoggedMessage[]): string {
  const from = messages[0]?.at;
  const more = '更早的消息没有列出。加大 --last（最多 200）';
  // --to takes in the whole minute, so it would show the same messages again.
  return from === messages.at(-1)?.at ? more : `${more}，或者用 --to ${from} 往前看`;
}

/** Why a message was answered or left, and what came of it. */
function noteOf(
  m: LoggedMessage,
  turnById: ReadonlyMap<string, TurnSummary>,
  lastSent: ReadonlyMap<string, string>,
  answered: ReadonlySet<string | null>,
): string {
  if (m.self) {
    if (m.turnId === null || lastSent.get(m.turnId) !== m.id || answered.has(m.turnId)) return '';
    const turn = turnById.get(m.turnId);
    return turn ? turnText(turn) : '';
  }
  if (m.turnId === null) return m.reason ?? '';
  const turn = turnById.get(m.turnId);
  return `${m.reason ?? ''}${turn ? `${outcomeText(turn)}（${turn.id}）` : '这一轮还没有结束，或者没有留下记录'}`;
}

/** What became of a 后台消息, with the commands that go on from there. */
export function resultText(r: OwnerResult): string {
  const said = r.reply === '' ? [] : ['角色的回答：', indented(r.reply, 2)];
  const sent =
    r.sent.length === 0
      ? []
      : ['发到聊天里的消息：', ...r.sent.map((t) => `- ${indented(t, 2).trimStart()}`)];
  const unsent = r.refusal === null ? [] : [`没有发到聊天里：${r.refusal}`];
  const isSilent = said.length === 0 && sent.length === 0;
  const details =
    r.turnId !== null && (r.status === 'failed' || r.refusal !== null || isSilent)
      ? [`这一轮的详细经过：eku api GET 'transcript?turnId=${r.turnId}&limit=1'`]
      : [];
  switch (r.status) {
    case 'queued':
    case 'running':
      return blocks([
        [
          r.status === 'queued' ? '角色在忙别的，还没有看到。' : '角色还没有处理完。',
          `再等一次：eku result ${r.id}`,
        ],
      ]);
    case 'asking':
      if (!r.draft) throw new Error('asking without a draft');
      return draftText(r.draft);
    case 'done':
      return blocks([
        isSilent ? ['角色没有回答，也没有往聊天里发消息。'] : said,
        sent,
        unsent,
        details,
      ]);
    case 'failed':
      return blocks([[`没有完成：${r.error ?? '没有说明原因'}`], said, sent, details]);
  }
}

/** Her text is indented: what stands at the margin is from this program. */
export function draftText({
  id,
  quote,
  text,
  message,
}: Draft & Partial<Pick<NonNullable<OpsChat['draft']>, 'message'>>): string {
  return blocks([
    ['角色想把这条消息发到聊天里，还没有发：'],
    [...(quote === null ? [] : [`  引用 ${oneLine(quote)}`]), indented(text, 2)],
    [
      ...(message === undefined ? [] : [`起因是后台消息 ${message.id}：${message.text}`]),
      `同意：eku approve ${id}`,
      `不发：eku reject ${id}`,
    ],
  ]);
}

function section(title: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [`${title}：没有`] : [`${title}：`, ...lines.map((l) => `  ${l}`)];
}

/** Paragraphs with an empty line between them. */
function blocks(parts: ReadonlyArray<readonly string[]>): string {
  return `${parts
    .filter((lines) => lines.length > 0)
    .map((lines) => lines.join('\n'))
    .join('\n\n')}\n`;
}

function indented(text: string, spaces: number): string {
  const space = ' '.repeat(spaces);
  return text.trimEnd().replace(/^(?=.)/gm, space);
}

function shown(time: string): string {
  return time.replace('T', ' ');
}
