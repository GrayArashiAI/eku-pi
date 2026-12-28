import type { Clock } from '../util/clock.js';
import { isRecord } from './tool-choice.js';

type Json = Record<string, unknown>;

/** How long a model goes without the search after its service refused a request for having it. */
const REFUSED_PAUSE_MS = 60 * 60_000;

/** Google's own numbering of its search results, as the model copies it: [1.1.2] or [1.1.2, 1.4.8]. */
const CITATION_RE = / ?\[\d+(?:\.\d+){2}(?:, ?\d+(?:\.\d+){2})*\]/g;

const recordsOf = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** What the server did itself, which a client has no part in: the search and its results. */
const isServerPart = (part: Json): boolean => 'toolCall' in part || 'toolResponse' in part;

const isCall = (part: Json): boolean => isRecord(part.functionCall);

/** Identifies a reply in the history: its first function call's signature, or else its ID. */
function replyKey(parts: readonly Json[]): string | null {
  const call = parts.find(isCall);
  if (!call) return null;
  if (typeof call.thoughtSignature === 'string') return call.thoughtSignature;
  const { functionCall } = call;
  return isRecord(functionCall) && typeof functionCall.id === 'string' ? functionCall.id : null;
}

function withoutCitations(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(CITATION_RE, '');
  if (Array.isArray(value)) return value.map(withoutCitations);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutCitations(v)]));
}

/** Gemini searches beside function tools from generation 3 on. */
export function searchesByItself(modelId: string): boolean {
  return /^gemini-/.test(modelId) && !/^gemini-[12]([.-]|$)/.test(modelId);
}

export interface GoogleSearchOptions {
  clock: Clock;
  /**
   * Until when a model goes without the search, by "providerId/modelId". One map for every
   * session, since a key that has no search has it in none.
   */
  pausedUntil: Map<string, number>;
  /** The tool whose text the chat sees; result numbers are taken out of its arguments. */
  sendTool: string;
  /** The service answers a request without the search and refuses it with the search. */
  onRefused: (step: { providerId: string; modelId: string }, reason: string) => void;
}

/**
 * Google Search inside Gemini's chat requests, for a session without a web_search tool. It works on
 * the requests as they go out and the replies as they come in, because pi neither asks for the
 * search nor keeps the parts of a reply that belong to it:
 * - a request that offers function tools gets the googleSearch tool beside them;
 * - when the service refuses that request (a free key has no search on these models), the request
 *   goes again as pi made it, and the search stays out for a while;
 * - the search and its results go back into the history while the session lives, since the model
 *   would otherwise search again for the next request of the same turn;
 * - the result numbers it writes into her messages are removed.
 */
export class GoogleSearch {
  /** Every part of the replies that searched, by replyKey. */
  private readonly searched = new Map<string, readonly Json[]>();

  constructor(private readonly opts: GoogleSearchOptions) {}

  /** Requests to this model carry the search now. */
  available(providerId: string, modelId: string): boolean {
    if (!searchesByItself(modelId)) return false;
    const until = this.opts.pausedUntil.get(`${providerId}/${modelId}`);
    return until === undefined || until <= this.opts.clock.now();
  }

  /** `fetch` for one model's requests. */
  wrap(
    step: { providerId: string; modelId: string },
    fetch: typeof globalThis.fetch,
  ): typeof fetch {
    return async (url, init) => {
      const plain = () => fetch(url, init);
      if (!this.available(step.providerId, step.modelId)) return plain();
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      if (!isRecord(body)) return plain();
      const tools = recordsOf(body.tools);
      if (!tools.some((t) => 'functionDeclarations' in t)) return plain();

      const history = this.restore(body.contents);
      const res = await fetch(url, {
        ...init,
        body: JSON.stringify({
          ...body,
          contents: history.contents,
          tools: [...tools, { googleSearch: {} }],
          toolConfig: {
            ...(isRecord(body.toolConfig) ? body.toolConfig : {}),
            includeServerSideToolInvocations: true,
          },
        }),
      });
      if (res.ok) return this.read(res, history.searched);
      if (res.status !== 400 && res.status !== 429) return res;
      const reason = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      const again = await plain();
      // Both refused: the request or the key is the problem, not the search.
      if (!again.ok) return again;
      this.opts.pausedUntil.set(
        `${step.providerId}/${step.modelId}`,
        this.opts.clock.now() + REFUSED_PAUSE_MS,
      );
      this.opts.onRefused(step, reason);
      return again;
    };
  }

  /**
   * The history with each remembered reply whole again. The function calls stay as the session has
   * them, since the results that follow name their IDs. Replies the history no longer has are
   * forgotten.
   */
  private restore(contents: unknown): { contents: unknown; searched: boolean } {
    const present = new Set<string>();
    const restored = Array.isArray(contents)
      ? contents.map((content: unknown) => {
          if (!isRecord(content) || content.role !== 'model') return content;
          const parts = recordsOf(content.parts);
          const key = replyKey(parts);
          const whole = key === null ? undefined : this.searched.get(key);
          if (key === null || !whole) return content;
          const calls = parts.filter(isCall);
          if (whole.filter(isCall).length !== calls.length) return content;
          present.add(key);
          let next = 0;
          return { ...content, parts: whole.map((p) => (isCall(p) ? calls[next++] : p)) };
        })
      : contents;
    for (const key of this.searched.keys()) if (!present.has(key)) this.searched.delete(key);
    return { contents: restored, searched: present.size > 0 };
  }

  /** The reply as it streams, without result numbers, remembered when it searched. */
  private read(res: Response, searchedBefore: boolean): Response {
    if (!res.body) return res;
    const parts: Json[] = [];
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let rest = '';
    const line = (text: string): string => {
      const data = /^data: ?(\{.*\})(\r?)$/.exec(text);
      if (!data?.[1]) return text;
      const event: unknown = JSON.parse(data[1]);
      const candidate = isRecord(event) ? recordsOf(event.candidates)[0] : undefined;
      const content = isRecord(candidate?.content) ? candidate.content : null;
      if (!content) return text;
      const cited = searchedBefore || parts.some(isServerPart);
      const own = recordsOf(content.parts);
      const shown = own.map((part) => this.shown(part, cited || own.some(isServerPart)));
      parts.push(...shown);
      if (shown.every((part, i) => part === own[i])) return text;
      content.parts = shown;
      return `data: ${JSON.stringify(event)}${data[2] ?? ''}`;
    };
    const stream = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
          rest = lines.pop() ?? '';
          if (lines.length === 0) return;
          controller.enqueue(encoder.encode(lines.map((l) => `${line(l)}\n`).join('')));
        },
        flush: (controller) => {
          rest += decoder.decode();
          if (rest !== '') controller.enqueue(encoder.encode(line(rest)));
          const key = replyKey(parts);
          if (key !== null && parts.some(isServerPart)) this.searched.set(key, parts);
        },
      }),
    );
    // The body is decoded and its length has changed.
    const headers = new Headers(res.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(stream, { status: res.status, statusText: res.statusText, headers });
  }

  /** A part as pi gets it. */
  private shown(part: Json, cited: boolean): Json {
    const { functionCall } = part;
    if (!cited || !isRecord(functionCall) || functionCall.name !== this.opts.sendTool) return part;
    return {
      ...part,
      functionCall: { ...functionCall, args: withoutCitations(functionCall.args) },
    };
  }
}
