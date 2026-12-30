import http from 'node:http';
import { buffer as readAll } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';

export interface ApiRequest {
  method: string;
  /** With the leading `/api/`; other characters than ASCII as they are. */
  path: string;
  body?: Buffer;
  contentType?: string;
}

export interface ApiAnswer {
  contentType: string;
  body: AsyncIterable<Buffer>;
}

/** Nothing listens on the socket: the program is not there, or not ready yet. */
class NotRunningError extends Error {
  override name = 'NotRunningError';
}

const START_WAIT_MS = 30_000;
const START_TICK_MS = 1_000;
/** The server answers after 20 s that work still goes on; the same request then waits further. */
const PENDING_REQUESTS = 4;

/** The running server, over the socket on which it asks for no login. */
export class EkuClient {
  constructor(
    private readonly socketPath: string,
    private readonly tell: (text: string) => void,
    /** How long a server that is not there may still be starting. */
    private readonly startWaitMs: number = START_WAIT_MS,
  ) {}

  /** The answer of a request the server took; everything else is thrown. */
  async answer(request: ApiRequest): Promise<ApiAnswer> {
    for (let asked = 1; ; asked += 1) {
      const response = await this.open(request);
      const contentType = response.headers['content-type'] ?? '';
      const status = response.statusCode ?? 0;
      if (status !== 202 && status < 400) return { contentType, body: response };
      const body = await readAll(response);
      if (status >= 400) throw new Error(refusalText(status, body.toString('utf8')));
      if (!isUnfinished(body)) return { contentType, body: only(body) };
      if (asked === PENDING_REQUESTS) {
        throw new Error(
          '还没有处理完。用 eku api 时，把同样的命令再执行一次就能接着等；用 eku put 时，过一会儿先看工作区里有没有这个文件',
        );
      }
    }
  }

  async json<T>(method: string, route: string, body?: unknown): Promise<T> {
    const answer = await this.answer({
      method,
      path: `/api/${route}`,
      ...(body !== undefined && { body: Buffer.from(JSON.stringify(body)) }),
    });
    return JSON.parse((await readAll(answer.body)).toString('utf8')) as T;
  }

  /** Right after `docker compose up` the program is still starting. No request has gone out then. */
  private async open(request: ApiRequest): Promise<http.IncomingMessage> {
    const end = performance.now() + this.startWaitMs;
    for (let tried = 1; ; tried += 1) {
      try {
        return await openRequest(this.socketPath, request);
      } catch (err) {
        if (!(err instanceof NotRunningError) || performance.now() >= end) throw err;
        if (tried === 1) this.tell('程序还没有启动好，等一会儿……\n');
        await sleep(START_TICK_MS);
      }
    }
  }
}

export function openRequest(socketPath: string, req: ApiRequest): Promise<http.IncomingMessage> {
  // Encodes what a request line cannot hold. To URL, a # would end the path.
  const url = new URL(req.path.replaceAll('#', '%23'), 'http://localhost');
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        method: req.method,
        path: url.pathname + url.search,
        headers: {
          host: url.host,
          ...(req.body && {
            'content-type': req.contentType ?? 'application/json',
            'content-length': req.body.length,
          }),
        },
      },
      resolve,
    );
    request.on('error', (err: NodeJS.ErrnoException) => reject(connectionError(err)));
    request.end(req.body);
  });
}

async function* only(body: Buffer): AsyncIterable<Buffer> {
  yield body;
}

function isUnfinished(body: Buffer): boolean {
  return (JSON.parse(body.toString('utf8')) as { pending?: boolean }).pending === true;
}

function refusalText(status: number, body: string): string {
  try {
    const { error, issues } = JSON.parse(body) as { error: string; issues?: unknown };
    return `${error}（${status}）${issues === undefined ? '' : `\n${JSON.stringify(issues)}`}`;
  } catch {
    return `${status} ${body}`;
  }
}

function connectionError(err: NodeJS.ErrnoException): Error {
  switch (err.code) {
    case 'ENOENT':
    case 'ECONNREFUSED':
      return new NotRunningError(
        '连不上 Eku π，程序可能没有启动成功，看 docker compose logs app。从源码运行时，DATA_DIR 要和程序用的相同',
      );
    case 'EACCES':
    case 'EPERM':
      return new Error('没有权限连接 Eku π。要用容器默认的用户运行，不要加 -u');
    case 'ECONNRESET':
      return new Error('连接断了，程序可能重启了。没有处理完的后台消息不会保留，需要重新发');
    default:
      return err;
  }
}
