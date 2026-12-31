import fs from 'node:fs';
import path from 'node:path';
import { buffer as readAll } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { characterPath, type FileAdded, SHARED_PLACE } from '@eku-pi/shared';
import { dataDirOf } from '../config/env.js';
import { localSocketPath } from '../control/local-socket.js';
import type { ChatLog } from '../ops/chat-log.js';
import type { OpsChat } from '../ops/chats.js';
import { isPending, type OwnerResult } from '../ops/owner-result.js';
import type { OpsStatus } from '../ops/status.js';
import { errorText } from '../util/error-text.js';
import { type CliIo, parseInteger, processIo, runCommand, UsageError } from './common.js';
import { EkuClient } from './eku-client.js';
import { draftText, messagesText, resultText, statusText } from './eku-text.js';

/** What `eku help` prints. src/cli and dist/cli sit at the same depth. */
export const GUIDE = path.resolve(import.meta.dirname, '../../../../docs/agent.md');
/** The heading in the guide from which on only `eku help api` prints it. */
const ROUTES_HEADING = '\n## 所有接口\n';

export const USAGE = `用法：
  eku help                               说明和例子
  eku help api                           所有接口
  eku status                             运行情况
  eku messages <对话> [--last 50] [--from <时间>] [--to <时间>]
                                         聊天记录，以及每条消息为什么回、为什么没回
  eku say <对话> <文字>                  给角色发后台消息，等到结果
  eku result <own_…>                     再等一次后台消息的结果
  eku approve <apv_…>                    同意角色把草稿发到聊天里
  eku reject <apv_…>                     不发这条草稿
  eku put <文件名>                       把标准输入里的文件放进共享区域，所有对话都能用
  eku put <对话> <文件名>                放进一个对话自己的工作区
  eku upload <用途> <文件名>             上传标准输入里的文件，给其他接口用
  eku api <方法> <路径> [JSON]           网页后台的任何操作
<对话> 写 id、名字或名字的一部分。<文字> 和 [JSON] 写 - 时从标准输入读。`;

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
/** Shells of agents often stop a command after two minutes. The server answers within 30 s. */
const RESULT_REQUESTS = 3;

export interface EkuIo extends CliIo {
  stdin(): Promise<Buffer>;
  stdoutBytes(chunk: Uint8Array): void;
}

interface Call {
  args: readonly string[];
  io: EkuIo;
  server: EkuClient;
}

/** Runs the command and gives its exit code. */
export async function runEku(
  argv: readonly string[],
  io: EkuIo,
  server: EkuClient,
): Promise<number> {
  const [command, ...args] = argv;
  let failed = false;
  const code = await runCommand(io, USAGE, async () => {
    if (command === undefined || ['help', '--help', '-h'].includes(command)) {
      io.stdout(guideText(args));
      return;
    }
    const run = COMMANDS[command];
    if (!run) throw new UsageError(`没有这个命令：${command}`);
    failed = (await run({ args, io, server })) === 'failed';
  });
  return code === 0 && failed ? 1 : code;
}

const COMMANDS: Record<string, (call: Call) => Promise<'failed' | undefined>> = {
  status: async ({ args, io, server }) => {
    expectCount(args, 0);
    io.stdout(statusText(await server.json<OpsStatus>('GET', 'status')));
    return undefined;
  },

  messages: async ({ args, io, server }) => {
    const { values, positionals } = parseMessagesArgs(args);
    const chat = await findChat(server, wanted(positionals, 1)[0]);
    const query = new URLSearchParams({
      ...(values.last !== undefined && { limit: String(parseInteger('last', values.last, 1)) }),
      ...(values.from !== undefined && { from: values.from }),
      ...(values.to !== undefined && { to: values.to }),
    });
    io.stdout(
      messagesText(
        chat,
        await server.json<ChatLog>('GET', `entities/${chat.id}/messages?${query}`),
      ),
    );
    return undefined;
  },

  say: async ({ args, io, server }) => {
    const [name, ...words] = args;
    if (name === undefined || words.length === 0) throw new UsageError('缺少对话或文字');
    // A shell adds a line break to what it pipes, and on Windows writes it in its own way.
    const text = (await argumentOrStdin(words, io)).replaceAll('\r\n', '\n').trimEnd();
    const chat = await findChat(server, name);
    if (chat.draft) {
      throw new Error(
        `「${chat.name}」有一条草稿在等确认，现在发后台消息会让它作废。先处理这条草稿。\n\n${draftText(chat.draft).trimEnd()}`,
      );
    }
    const { id } = await server.json<{ id: string }>('POST', `entities/${chat.id}/owner-messages`, {
      text,
    });
    // At once: whoever stops the waiting needs the id.
    io.stdout(
      `后台消息已经交给「${chat.character}」，编号 ${id}。「${chat.name}」里的人看不到这条消息。\n\n`,
    );
    return showResult(server, io, id);
  },

  result: ({ args, io, server }) => showResult(server, io, wanted(args, 1)[0]),
  approve: (call) => answerDraft(call, true),
  reject: (call) => answerDraft(call, false),

  put: async ({ args, io, server }) => {
    const [chatName, name] = args.length === 1 ? [null, ...wanted(args, 1)] : wanted(args, 2);
    if (chatName === null && (await chatsOf(server)).some((chat) => isCalled(chat, name))) {
      throw new UsageError(`「${name}」是一个对话，后面还要写文件名`);
    }
    const chat = chatName === null ? null : await findChat(server, chatName);
    const place = chat?.id ?? SHARED_PLACE;
    const uploadId = await upload(server, io, 'workspace_file', name);
    const { path: file, created } = await server.json<FileAdded>('POST', `files/${place}`, {
      uploadId,
      folder: '',
      name,
      existing: 'number',
    });
    const where = chat ? `「${chat.name}」的工作区` : '共享区域';
    const done = created ? `已经放进${where}` : `${where}里已经有同样的文件`;
    io.stdout(`${done}，路径是 ${characterPath(place, file)}\n`);
    return undefined;
  },

  upload: async ({ args, io, server }) => {
    const [purpose, name] = wanted(args, 2);
    io.stdout(`${await upload(server, io, purpose, name)}\n`);
    return undefined;
  },

  api: async ({ args, io, server }) => {
    const [method, route, ...rest] = args;
    if (method === undefined || route === undefined) throw new UsageError('缺少方法或路径');
    if (!METHODS.includes(method.toUpperCase())) {
      throw new UsageError(`方法只能是 ${METHODS.join('、')}：${method}`);
    }
    const body = rest.length === 0 ? undefined : jsonText(await argumentOrStdin(rest, io));
    const target = apiPath(route);
    // This one never ends.
    if (target.startsWith('/api/transcript/live')) {
      throw new Error('这个接口只给网页用。看聊天用 eku messages，等结果用 eku result');
    }
    const answer = await server.answer({
      method: method.toUpperCase(),
      path: target,
      ...(body !== undefined && { body: Buffer.from(body) }),
    });
    let last: number | undefined;
    for await (const chunk of answer.body) {
      io.stdoutBytes(chunk);
      last = chunk.at(-1);
    }
    // A file has to stay as it is.
    if (/json|text/.test(answer.contentType) && last !== undefined && last !== 0x0a) {
      io.stdout('\n');
    }
    if (last === undefined) io.stderr('完成，没有返回内容\n');
    return undefined;
  },
};

/** The whole guide without its list of routes, or only that list. */
function guideText(args: readonly string[]): string {
  const guide = fs.readFileSync(GUIDE, 'utf8');
  const at = guide.indexOf(ROUTES_HEADING) + 1;
  if (args.length === 0) return guide.slice(0, at);
  if (args.length === 1 && args[0] === 'api') return guide.slice(at);
  throw new UsageError('只有 eku help 和 eku help api');
}

async function showResult(server: EkuClient, io: EkuIo, id: string): Promise<'failed' | undefined> {
  const read = () => server.json<OwnerResult>('GET', `owner-messages/${encodeURIComponent(id)}`);
  let result = await read();
  for (let asked = 1; isPending(result) && asked < RESULT_REQUESTS; asked += 1) {
    result = await read();
  }
  io.stdout(resultText(result));
  return result.status === 'failed' ? 'failed' : undefined;
}

async function answerDraft(
  { args, io, server }: Call,
  approved: boolean,
): Promise<'failed' | undefined> {
  const [id] = wanted(args, 1);
  const chat = (await chatsOf(server)).find(({ draft }) => draft?.id === id);
  if (!chat?.draft) {
    throw new Error(
      '这条草稿已经不用确认了：主人在网页上处理过，或者等得太久作废了。后来怎么样，用 eku result 看那条后台消息',
    );
  }
  await server.json('POST', `entities/${chat.id}/send-approvals/${id}`, { approved });
  return showResult(server, io, chat.draft.message.id);
}

/** Sends what comes from the standard input; gives the id that other routes take. */
async function upload(
  server: EkuClient,
  io: EkuIo,
  purpose: string,
  name: string,
): Promise<string> {
  const bytes = await io.stdin();
  if (bytes.length === 0) {
    throw new UsageError('标准输入里没有文件，要写成 eku … < 文件。docker exec 要加 -i');
  }
  const { id, chunkBytes } = await server.json<{ id: string; chunkBytes: number }>(
    'POST',
    'uploads',
    // The time keeps the server from going on with an earlier upload of the same name and size.
    { purpose, name, size: bytes.length, lastModified: io.now() },
  );
  for (let index = 0; index * chunkBytes < bytes.length; index += 1) {
    const { body } = await server.answer({
      method: 'PUT',
      path: `/api/uploads/${id}/chunks/${index}`,
      body: bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes),
      contentType: 'application/octet-stream',
    });
    await readAll(body);
  }
  return id;
}

async function chatsOf(server: EkuClient): Promise<OpsChat[]> {
  return (await server.json<{ chats: OpsChat[] }>('GET', 'chats')).chats;
}

const isCalled = (chat: OpsChat, name: string) => chat.id === name || chat.name === name;

/** The chat with this id or name, or the only one with this in its name. */
async function findChat(server: EkuClient, name: string): Promise<OpsChat> {
  const chats = await chatsOf(server);
  const exact = chats.filter((chat) => isCalled(chat, name));
  const found = exact.length > 0 ? exact : chats.filter((chat) => chat.name.includes(name));
  const [only, ...others] = found;
  if (only && others.length === 0) return only;
  throw new Error(
    [
      only ? `有几个对话都符合「${name}」，请写 id：` : `没有「${name}」这个对话，现有的：`,
      ...(only ? found : chats).map((chat) => `  ${chat.id} ${chat.name}`),
    ].join('\n'),
  );
}

function parseMessagesArgs(args: readonly string[]) {
  try {
    return parseArgs({
      args: [...args],
      options: { last: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } },
      allowPositionals: true,
    });
  } catch (err) {
    throw new UsageError(`参数有误：${errorText(err)}`);
  }
}

function expectCount(args: readonly string[], count: number): void {
  if (args.length !== count) throw new UsageError(`要写 ${count} 个参数，现在有 ${args.length} 个`);
}

function wanted(args: readonly string[], count: 1): [string];
function wanted(args: readonly string[], count: 2): [string, string];
function wanted(args: readonly string[], count: number): string[] {
  expectCount(args, count);
  return [...args];
}

/** A shell in between, such as that of ssh, can have split the text at its spaces. */
async function argumentOrStdin(words: readonly string[], io: EkuIo): Promise<string> {
  if (words.length !== 1 || words[0] !== '-') return words.join(' ');
  // A file from Windows can begin with a mark of its encoding, which JSON does not know.
  return (await io.stdin()).toString('utf8').replace(/^\uFEFF/, '');
}

function jsonText(text: string): string {
  try {
    JSON.parse(text);
    return text;
  } catch (err) {
    throw new UsageError(
      `这不是 JSON：${errorText(err)}。引号可能被 shell 去掉了，可以写 - 再从标准输入传进来`,
    );
  }
}

/** `personas`, `api/personas` and `/api/personas` are the same. */
function apiPath(route: string): string {
  if (/^[a-z]:[\\/]/i.test(route)) {
    throw new UsageError(`Git Bash 改写了以 / 开头的路径，请去掉开头的 /：${route}`);
  }
  return `/api/${route.replace(/^\/?(api\/)?/, '')}`;
}

if (import.meta.main) {
  // Such as `eku api … | head`, which reads no further.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
    process.exit();
  });
  const io: EkuIo = {
    ...processIo(),
    stdin: () => readAll(process.stdin),
    stdoutBytes: (chunk) => {
      process.stdout.write(chunk);
    },
  };
  const server = new EkuClient(localSocketPath(dataDirOf()), io.stderr);
  process.exitCode = await runEku(process.argv.slice(2), io, server);
}
