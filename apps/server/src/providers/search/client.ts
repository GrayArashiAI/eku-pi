import { cutText } from '@eku-pi/shared';
import type { AppSettingsService } from '../../settings/app-settings.js';
import type { RuntimeSettings } from '../../settings/runtime-settings.js';
import { oneLine } from '../../util/text.js';
import type { ToolTimeSlot } from '../../util/tool-budget.js';
import type { RoleScope, RoleStepRunner } from '../role-steps.js';
import type { SearchHit, SearchResult, SearchTransport } from './types.js';

/** A search result with the step that answered it. */
export interface SearchAnswer {
  result: SearchResult;
  providerId: string;
  modelId: string;
}

export interface WebSearchClient {
  /** At least one usable web_search step. Reads the DB, no network. */
  isAvailable(modelGroupId: string): boolean;
  /** At least one of those steps can find pictures. */
  findsPictures(modelGroupId: string): boolean;
  /**
   * With `pictures`, the steps that can find pictures are asked before the others.
   * Throws RoleUnavailableError / RoleStepsFailedError; a halted turn rejects with its reason.
   */
  search(
    scope: RoleScope,
    query: string,
    time: ToolTimeSlot,
    opts?: { pictures?: boolean },
  ): Promise<SearchAnswer>;
}

/** What the tool shows: at most `count` hits, one-line titles and snippets, bounded lengths. */
function shapeResult(
  result: SearchResult,
  count: number,
  s: RuntimeSettings['webSearch'],
): SearchResult {
  const hits: SearchHit[] = result.hits.slice(0, count).map((hit) => ({
    title: oneLine(hit.title),
    url: hit.url,
    snippet: cutText(oneLine(hit.snippet), s.snippetMaxChars),
  }));
  return {
    hits,
    ...(result.pictures
      ? {
          pictures: result.pictures.slice(0, count).map(({ url, description }) => ({
            url,
            description:
              description === null ? null : cutText(oneLine(description), s.snippetMaxChars),
          })),
        }
      : {}),
  };
}

/**
 * Web search on the web_search steps of the entity's model group. The services are
 * independent of each other, so a step that times out says nothing about the next one.
 */
export class ModelGroupSearchClient implements WebSearchClient {
  constructor(
    private readonly opts: {
      runner: RoleStepRunner<SearchTransport>;
      settings: AppSettingsService;
    },
  ) {}

  isAvailable(modelGroupId: string): boolean {
    return this.opts.runner.usable(modelGroupId).length > 0;
  }

  findsPictures(modelGroupId: string): boolean {
    return this.opts.runner.usable(modelGroupId).some((u) => u.transport.findsPictures);
  }

  async search(
    scope: RoleScope,
    query: string,
    time: ToolTimeSlot,
    { pictures = false }: { pictures?: boolean } = {},
  ): Promise<SearchAnswer> {
    const s = this.opts.settings.get().webSearch;
    const req = {
      query,
      count: s.resultCount,
      snippetMaxChars: s.snippetMaxChars,
      pictures,
    };
    return this.opts.runner.run(
      scope,
      {
        signal: time.signal,
        timeoutMs: s.timeoutSec * 1000,
        deadline: time.deadline,
        stopOnTimeout: false,
        ...(pictures ? { first: (transport) => transport.findsPictures } : {}),
      },
      async (transport, step, signal) => ({
        value: {
          result: shapeResult(await transport.search(req, step, signal), req.count, s),
          providerId: step.provider.id,
          modelId: step.step.modelId,
        },
      }),
    );
  }
}
